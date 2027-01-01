import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RUNE_NOW,
  RUNE_PROVIDER_ID,
  bootQuotaHarness,
  collectNodes,
  createRuneHarness,
  findByKey,
  flushMicrotasks,
  isPollDelayHandle,
  loadRuneHelpers,
  quotaEntry,
  rpcOutput,
  settingsPayload,
  type RuneHarness,
} from "./helpers/rune-harness.ts";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..");
const runeDir = path.join(repoRoot, "src", "rune");
const helpers = loadRuneHelpers();

const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
  version: string;
  files: string[];
  exports: Record<string, string>;
};

const NOW = RUNE_NOW;
const PROVIDER_ID = RUNE_PROVIDER_ID;

function readTomlString(text: string, key: string): string | null {
  const match = new RegExp(`^${key}[ \t]*=[ \t]*"([^"]*)"`, "m").exec(text);
  return match === null ? null : match[1];
}

function settingsSearchEntries(manifest: string) {
  return manifest
    .split("[[settings_search]]")
    .slice(1)
    .map((block) => ({
      id: readTomlString(block, "id"),
      page: readTomlString(block, "page"),
      title: readTomlString(block, "title"),
      description: readTomlString(block, "description"),
      keywords: readTomlString(block, "keywords"),
    }));
}

describe("Rune plugin manifest", () => {



  test("packaged Rune files stay within the #73679 remote/web GUI file-set limits", () => {
    expect(packageJson.files).toContain("src");
    expect(packageJson.files).toContain("!src/rune/tsconfig.json");

    const packagedFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(fullPath);
        else if (entry.isFile()) packagedFiles.push(path.relative(runeDir, fullPath).split(path.sep).join("/"));
      }
    };
    walk(runeDir);
    const files = packagedFiles.filter((file) => file !== "tsconfig.json").sort();

    expect(files.length).toBeGreaterThan(0);
    expect(files.length).toBeLessThan(512);

    let totalBytes = 0;
    const oversized: string[] = [];
    const declarationFiles: string[] = [];
    const unsupported: string[] = [];
    const keptExtensions = new Set([".js", ".jsx", ".ts", ".tsx", ".json", ".html", ".css", ".wgsl"]);
    for (const file of files) {
      const size = statSync(path.join(runeDir, file)).size;
      totalBytes += size;
      if (size >= 2 * 1024 * 1024) oversized.push(file);
      if (file.endsWith(".d.ts")) declarationFiles.push(file);
      const isIconSvg = file.startsWith("icons/") && file.endsWith(".svg") && file.split("/").length <= 3;
      const extension = file === "plugin.toml" ? "plugin.toml" : path.extname(file);
      if (!isIconSvg && extension !== "plugin.toml" && !keptExtensions.has(extension)) unsupported.push(file);
    }

    expect(oversized).toEqual([]);
    expect(declarationFiles).toEqual([]);
    expect(unsupported).toEqual([]);
    expect(totalBytes).toBeLessThan(16 * 1024 * 1024);
  });




});

describe("Rune helper units", () => {
  test("helpers.js bundle exports and executes key helpers accurately (parity smoke)", () => {
    const payload = settingsPayload({
      effective: {
        tui: { quotaIndicator: true, sidebar: false },
        gui: { quotaPill: false },
        updates: { autoCheck: false },
        codeMode: { enabled: false, mcpAllow: [" a ", "a", "b"], mcpDeny: ["c"] },
        skills: false,
        quotaBridge: { enabled: false, port: 8123 },
        authMethod: "oauth-personal",
        mcpForward: { enabled: true, allow: ["x"] },
      },
      quotaBridgePort: { port: 8123, source: "storage", readOnly: false },
      availableMcpServers: [
        { name: "fs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true, disabled: false, codemode: true },
        { name: "   " },
      ],
      updatedAt: 1234,
    });
    const snapshot = helpers.parseSettingsSnapshot(payload);
    expect(snapshot.effective).toEqual({
      tui: { quotaIndicator: true, sidebar: false, commands: true },
      gui: { quotaPill: "off", commands: true },
      updates: { autoCheck: false },
      codeMode: { enabled: false, mcpAllow: [" a ", "a", "b"], mcpDeny: ["c"], mcpAllowlistOnly: false },
      skills: false,
      worktrees: true,
      quotaBridge: { enabled: false, port: 8123 },
      authMethod: "oauth-personal",
      mcpForward: { enabled: true, allow: ["x"], deny: [] },
    });
    expect(snapshot.quotaBridgePort).toEqual({ port: 8123, source: "storage", readOnly: false });
    expect(snapshot.updatedAt).toBe(1234);
    expect(helpers.parseSettingsSnapshot({})).toBeUndefined();
    const event = helpers.parseSettingsChangedEvent({ data: settingsPayload({ requiresRefresh: true, changedKeys: ["gui"] }) });
    expect(event.requiresRefresh).toBe(true);
    expect(event.changedKeys).toEqual(["gui"]);
    expect(event.effective.gui).toEqual({ quotaPill: "auto", commands: true });
    expect(helpers.countSettingsOverrides(undefined)).toBe(0);
    expect(helpers.countSettingsOverrides({ skills: false, quotaBridge: { hasTokenOverride: true } })).toBe(2);
    expect(
      helpers.buildMcpServerRows(
        [{ name: "fs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true }],
        ["fs", "ghost"],
        [],
        "codeMode",
      ),
    ).toEqual([
      { name: "fs", enabled: true, available: true, eligible: true, description: "local · connected" },
      { name: "ghost", enabled: false, available: false, eligible: false, description: "Not in OpenCode MCP settings (click to remove)" },
    ]);
    expect(helpers.toggleMcpServerAccess(["a", "b"], ["c"], "b", false, "codeMode")).toEqual({ allow: ["a"], deny: ["c", "b"] });
    expect(helpers.toggleMcpServerAccess(["a"], ["c"], "b", true, "codeMode")).toEqual({ allow: ["a", "b"], deny: ["c"] });
    expect(helpers.toggleMcpServerAccess([], ["c"], "b", true, "codeMode")).toEqual({ allow: [], deny: ["c"] });
    expect(helpers.toggleMcpServerAccess([], [], "b", true, "mcpForward")).toEqual({ allow: ["b"], deny: [] });
    expect(helpers.toggleMcpServerAccess(["b"], [], "b", false, "mcpForward")).toEqual({ allow: [], deny: [] });
    expect(helpers.removeMcpServerFromLists(["a", "b"], ["b", "c"], "b")).toEqual({ allow: ["a"], deny: ["c"] });
    expect(helpers.describeAgyControlValue(helpers.RUNE_SETTINGS_CONTROL_ROWS.find((row: any) => row.id === "agy-gui-quota-pill"), snapshot.effective)).toBe(
      "Hide the quota pill.",
    );
    const runeAuthRow = helpers.RUNE_SETTINGS_CONTROL_ROWS.find((row: any) => row.id === "agy-bridge-auth-method");
    expect(runeAuthRow.options.map((option: any) => option.value)).toEqual(["", "oauth-personal", "gemini-api-key", "agent-platform"]);
    expect(runeAuthRow.options.map((option: any) => option.value)).not.toContain("oauth-business");
    expect(runeAuthRow.options[1].label).toContain("Work");
    expect(runeAuthRow.options[1].description).toContain("Enterprise");
    const token = "k".repeat(32);
    expect(helpers.validateQuotaBridgeTokenInput(token)).toEqual({ ok: true, token });
    expect(helpers.validateQuotaBridgeTokenInput("short")).toEqual({ ok: false, message: "Quota bridge token must be at least 32 characters." });
    expect(helpers.validateQuotaBridgeTokenInput(" " + token).message).toBe("Remove spaces or whitespace at the start or end of the token.");
    expect(helpers.validateQuotaBridgeTokenInput(null)).toEqual({ ok: false, message: "Quota bridge token must be text, or leave empty to clear." });
    expect(helpers.describeQuotaBridgeToken({ configured: false, source: "none", readOnly: false })).toBe(
      "Using a temporary session token. Enter 32+ characters to set a fixed token.",
    );
    expect(helpers.describeQuotaBridgePort({ port: 0, source: "default", readOnly: false })).toBe(
      "Using an automatic localhost port. Enter 1 to 65535 to set a fixed port.",
    );
    expect(helpers.isBlockActive(undefined, NOW)).toBe(false);
    expect(helpers.isBlockActive({ kind: "tos_disabled" }, NOW)).toBe(true);
    expect(helpers.isBlockActive({ kind: "cooldown", untilMs: NOW + 1 }, NOW)).toBe(true);
    expect(helpers.isBlockActive({ kind: "cooldown", untilMs: NOW - 1 }, NOW)).toBe(false);
    const dialogMessage = helpers.formatQuotaDialogMessage(
      [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 42.4, resetTimeIso: new Date(NOW + 2 * 60 * 60 * 1000 + 30 * 1000).toISOString() }],
      "fallback",
      NOW,
    );
    expect(dialogMessage).toContain("42%");
    expect(dialogMessage).toContain("resets in 2h 0m");
    expect(helpers.formatQuotaDialogMessage([], "fallback text", NOW)).toBe("fallback text");
    expect(helpers.formatSettingsError({ data: { code: "invalid_token" } })).toBe("Quota bridge token must be at least 32 characters.");
    expect(helpers.formatSettingsError({ message: "Boom" })).toBe("Boom");
    expect(helpers.shouldRunAutoUpdateCheck({ autoCheck: true, lastCheckedAt: NOW - 25 * 60 * 60 * 1000 }, NOW)).toBe(true);
    expect(helpers.shouldRunAutoUpdateCheck({ autoCheck: false, lastCheckedAt: 0 }, NOW)).toBe(false);
    expect(helpers.shouldRunAutoUpdateCheck({ autoCheck: true, lastCheckedAt: NOW - 60_000 }, NOW)).toBe(false);
    expect(
      helpers.buildModelQuotaBadges(
        [
          { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro" },
          { providerId: "opencode", modelId: "gpt-5" },
        ],
        [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
        { kind: "none" },
        NOW,
      ),
    ).toEqual([{ providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "82%", critical: false }]);
  });









  test("buildComposerPillView renders bucket, pace/reset, alert, idle, and update rows", () => {
    const actions = {
      showStatus() {},
      showVerboseStatus() {},
      showQuota() {},
      refreshSession() {},
      checkForUpdates() {},
    };
    const healthy = helpers.buildComposerPillView({
      providerID: PROVIDER_ID,
      modelID: "gemini-2.5-pro",
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
      nowMs: NOW,
      idleIcon: "antigravity",
      actions,
    });
    expect(healthy.label).toBe("AGY 82%");
    expect(healthy.title).toBe("Antigravity");
    expect(healthy.icon).toBe("antigravity");
    expect(healthy.tone).toBeUndefined();
    expect(healthy.rows).toEqual([
      {
        id: "bucket-0",
        label: "Gemini 2.5 Pro",
        color: "markdown-quote",
        percent: 82,
        kind: "info",
        tooltip: "Gemini 2.5 Pro: 82% left (good).",
        paceText: "good",
        paceLevel: "ok",
      },
      { id: "status", label: "Show status", icon: "info", kind: "action", run: actions.showStatus },
      {
        id: "status-verbose",
        label: "Show verbose status",
        icon: "code-lines",
        kind: "action",
        run: actions.showVerboseStatus,
      },
      {
        id: "quota",
        label: "Refresh quota",
        icon: "refresh",
        keepOpen: true,
        kind: "action",
        run: actions.showQuota,
      },
      {
        id: "refresh",
        label: "Refresh session",
        icon: "refresh",
        kind: "action",
        run: actions.refreshSession,
      },
      {
        id: "update",
        label: "Check for updates",
        icon: "download",
        kind: "action",
        run: actions.checkForUpdates,
      },
    ]);
    expect(healthy.rows.filter((row: any) => row.kind === "action").every((row: any) => typeof row.run === "function")).toBe(true);

    const low = helpers.buildComposerPillView({
      providerID: PROVIDER_ID,
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 5 }],
      nowMs: NOW,
      idleIcon: "antigravity",
    });
    expect(low.label).toBe("AGY 5%");
    expect(low.tone).toBe("accent");
    expect(low.icon).toBe("antigravity");
    expect(low.rows).toEqual([
      {
        id: "bucket-0",
        label: "Gemini 2.5 Pro",
        color: "markdown-heading",
        percent: 5,
        kind: "info",
        tooltip: "Gemini 2.5 Pro: 5% left (very low).",
        paceText: "very low",
        paceLevel: "low",
      },
    ]);

    const otherProvider = helpers.buildComposerPillView({ providerID: "opencode", entries: [], nowMs: NOW });
    expect(otherProvider).toBeUndefined();
    {
    const hour = 60 * 60 * 1000;
    const view = helpers.buildComposerPillView({
      providerID: PROVIDER_ID,
      entries: [
        { name: "gemini-5h", label: "Gemini 5h", percentRemaining: 80, resetTimeIso: new Date(NOW + 4 * hour).toISOString() },
        { name: "gemini-empty", label: "Gemini Empty", percentRemaining: 0 },
        { name: "gemini-full", label: "Gemini Full", percentRemaining: 100 },
      ],
      nowMs: NOW,
      utcOffset: () => 0,
    });
    expect(view.rows.map((row: any) => row.id)).toEqual(["bucket-0", "bucket-1", "bucket-2"]);
    expect(view.rows[0]).toMatchObject({
      paceText: "enough until reset",
      paceLevel: "ok",
      color: "markdown-quote",
      remaining: "4h",
      resetBrief: "15 Nov 02:13",
    });
    expect(view.rows[1]).toMatchObject({ paceText: "empty", paceLevel: "low", color: "markdown-heading" });
    expect("paceText" in view.rows[2]).toBe(false);
    expect("remaining" in view.rows[2]).toBe(false);
    expect("resetBrief" in view.rows[2]).toBe(false);
    }
    {
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;
    const view = helpers.buildComposerPillView({
      providerID: PROVIDER_ID,
      entries: [
        { name: "sub-minute", label: "Sub Minute", percentRemaining: 50, resetTimeIso: new Date(NOW + 30 * 1000).toISOString() },
        { name: "elapsed", label: "Elapsed", percentRemaining: 50, resetTimeIso: new Date(NOW - 1000).toISOString() },
        { name: "minutes", label: "Minutes", percentRemaining: 50, resetTimeIso: new Date(NOW + 5 * minute).toISOString() },
        { name: "hours-minutes", label: "Hours Minutes", percentRemaining: 50, resetTimeIso: new Date(NOW + 2 * hour + 30 * minute).toISOString() },
        { name: "hours", label: "Hours", percentRemaining: 50, resetTimeIso: new Date(NOW + 2 * hour).toISOString() },
        { name: "days", label: "Days", percentRemaining: 50, resetTimeIso: new Date(NOW + 5 * day).toISOString() },
        { name: "days-hours", label: "Days Hours", percentRemaining: 50, resetTimeIso: new Date(NOW + 5 * day + 3 * hour).toISOString() },
        { name: "next-year", label: "Next Year", percentRemaining: 50, resetTimeIso: "2025-01-01T05:04:00.000Z" },
        { name: "full", label: "Full", percentRemaining: 100, resetTimeIso: new Date(NOW + 5 * day).toISOString() },
      ],
      nowMs: NOW,
      utcOffset: () => 0,
    });
    expect(view.rows.map((row: any) => row.remaining)).toEqual([
      "<1m",
      "now",
      "5m",
      "2h30m",
      "2h",
      "5d",
      "5d3h",
      "413d6h",
      undefined,
    ]);
    expect(view.rows[0]).toMatchObject({ resetBrief: "22:13" });
    expect(view.rows[1]).toMatchObject({ resetBrief: "22:13" });
    expect(view.rows[2]).toMatchObject({ resetBrief: "22:18" });
    expect(view.rows[3]).toMatchObject({ resetBrief: "15 Nov 00:43" });
    expect(view.rows[4]).toMatchObject({ resetBrief: "15 Nov 00:13" });
    expect(view.rows[5]).toMatchObject({ resetBrief: "19 Nov 22:13" });
    expect(view.rows[6]).toMatchObject({ resetBrief: "20 Nov 01:13" });
    expect(view.rows[7]).toMatchObject({ resetBrief: "01 Jan 2025 05:04" });
    expect("remaining" in view.rows[8]).toBe(false);
    expect("resetBrief" in view.rows[8]).toBe(false);
    }
    {
    const actions = {
      showStatus() {},
      showVerboseStatus() {},
      showQuota() {},
      refreshSession() {},
      checkForUpdates() {},
    };
    const entries = [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }];

    const cooldown = helpers.buildComposerPillView({
      providerID: PROVIDER_ID,
      entries,
      nowMs: NOW,
      block: { kind: "cooldown", untilMs: NOW + 45000, message: "Antigravity cooldown active." },
      actions,
    });
    expect(cooldown.label).toBe("AGY paused · 45s");
    expect(cooldown.tone).toBe("warning");
    expect(cooldown.icon).toBe("warning");
    expect(cooldown.rows[0]).toEqual({
      id: "alert",
      label: "Antigravity cooldown active.",
      icon: "warning",
      tone: "warning",
      detail: "paused · 45s",
      kind: "info",
    });
    expect(cooldown.rows[1].id).toBe("bucket-0");

    const tos = helpers.buildComposerPillView({
      providerID: PROVIDER_ID,
      nowMs: NOW,
      block: { kind: "tos_disabled", message: "Antigravity access is disabled on this account for a Terms of Service violation." },
    });
    expect(tos.label).toBe("AGY disabled");
    expect(tos.tone).toBe("danger");
    expect(tos.rows[0]).toEqual({
      id: "alert",
      label: "Antigravity access is disabled on this account for a Terms of Service violation.",
      icon: "circle-exclamation",
      tone: "danger",
      detail: "ToS",
      kind: "info",
    });

    const loading = helpers.buildComposerPillView({ providerID: PROVIDER_ID, nowMs: NOW, loading: true, idleIcon: "antigravity" });
    expect(loading.label).toBe("AGY …");
    expect(loading.icon).toBe("antigravity");
    expect("tone" in loading).toBe(false);
    expect(loading.rows).toEqual([]);

    const idle = helpers.buildComposerPillView({ providerID: PROVIDER_ID, nowMs: NOW, idleIcon: "antigravity" });
    expect(idle.label).toBe("AGY");
    expect(idle.rows).toEqual([]);

    const updateAvailable = helpers.buildComposerPillView({
      providerID: PROVIDER_ID,
      nowMs: NOW,
      idleIcon: "antigravity",
      actions,
      updateAvailable: true,
    });
    expect(updateAvailable.rows.map((row: any) => row.id)).toEqual(["status", "status-verbose", "quota", "refresh", "update"]);
    expect(updateAvailable.rows[2]).toEqual({
      id: "quota",
      label: "Refresh quota",
      icon: "refresh",
      keepOpen: true,
      kind: "action",
      run: actions.showQuota,
    });
    expect(updateAvailable.rows[4]).toEqual({
      id: "update",
      label: "Update available",
      detail: "Install",
      icon: "download",
      tone: "success",
      kind: "action",
      run: actions.checkForUpdates,
    });
    }
  });

  test("buildComposerPillView shows quota feedback and uses formatDate/formatPercent with fallbacks", () => {
    const actions = {
      showStatus() {},
      showVerboseStatus() {},
      showQuota() {},
      refreshSession() {},
      checkForUpdates() {},
    };
    const base = {
      providerID: PROVIDER_ID,
      nowMs: NOW,
      idleIcon: "antigravity",
      actions,
    };
    const refreshed = helpers.buildComposerPillView({ ...base, quotaRefreshed: true });
    expect(refreshed.rows.find((row: any) => row.id === "quota")).toEqual({
      id: "quota",
      label: "Refresh quota",
      icon: "refresh",
      detail: "Updated",
      tone: "success",
      keepOpen: true,
      kind: "action",
      run: actions.showQuota,
    });

    const loading = helpers.buildComposerPillView({ ...base, quotaRefreshed: true, loading: true });
    const loadingQuota = loading.rows.find((row: any) => row.id === "quota");
    expect(loadingQuota).toEqual({
      id: "quota",
      label: "Refresh quota",
      icon: "refresh",
      detail: "Refreshing…",
      keepOpen: true,
      kind: "action",
      run: actions.showQuota,
    });
    expect("tone" in loadingQuota).toBe(false);

    const idle = helpers.buildComposerPillView(base);
    expect(idle.rows.find((row: any) => row.id === "quota")).toEqual({
      id: "quota",
      label: "Refresh quota",
      icon: "refresh",
      keepOpen: true,
      kind: "action",
      run: actions.showQuota,
    });

    const updated = helpers.buildComposerPillView({ ...base, utcOffset: () => 0, quotaUpdatedAt: NOW });
    expect(updated.rows.find((row: any) => row.id === "quota")).toEqual({
      id: "quota",
      label: "Refresh quota",
      icon: "refresh",
      detail: "Updated 22:13",
      color: "text-weaker",
      keepOpen: true,
      kind: "action",
      run: actions.showQuota,
    });

    const updatedLoading = helpers.buildComposerPillView({ ...base, utcOffset: () => 0, quotaUpdatedAt: NOW, loading: true });
    expect(updatedLoading.rows.find((row: any) => row.id === "quota")).toEqual({
      id: "quota",
      label: "Refresh quota",
      icon: "refresh",
      detail: "Refreshing…",
      keepOpen: true,
      kind: "action",
      run: actions.showQuota,
    });

    const updatedRefreshed = helpers.buildComposerPillView({ ...base, utcOffset: () => 0, quotaUpdatedAt: NOW, quotaRefreshed: true });
    expect(updatedRefreshed.rows.find((row: any) => row.id === "quota")).toEqual({
      id: "quota",
      label: "Refresh quota",
      icon: "refresh",
      detail: "Updated",
      tone: "success",
      keepOpen: true,
      kind: "action",
      run: actions.showQuota,
    });
    {
    const day = 24 * 60 * 60 * 1000;
    const resetMs = NOW + 2 * day;
    const entries = [{ name: "gemini-weekly", label: "Gemini Weekly", percentRemaining: 82, resetTimeIso: new Date(resetMs).toISOString() }];
    const base = {
      providerID: PROVIDER_ID,
      modelID: "gemini-2.5-pro",
      entries,
      nowMs: NOW,
      utcOffset: () => 0,
      quotaUpdatedAt: NOW,
      idleIcon: "antigravity",
      actions: { showStatus() {}, showVerboseStatus() {}, showQuota() {}, refreshSession() {} },
    };

    const dateCalls: Array<[number, string]> = [];
    const formatted = helpers.buildComposerPillView({
      ...base,
      formatDate: (ms: number, style: string) => {
        dateCalls.push([ms, style]);
        return `DATE:${style}:${ms}`;
      },
      formatPercent: (pct: number) => `pct-${pct}`,
    });
    const formattedBucket = formatted.rows.find((row: any) => row.id === "bucket-0");
    expect(formattedBucket.percentText).toBe("pct-82");
    expect(formattedBucket.percent).toBe(82);
    expect("detail" in formattedBucket).toBe(false);
    expect("icon" in formattedBucket).toBe(false);
    expect(formattedBucket.remaining).toBe("2d");
    expect(formattedBucket.resetBrief).toBe(`DATE:monthDayTime:${resetMs}`);
    expect(formatted.rows.find((row: any) => row.id === "quota").detail).toBe(`Updated DATE:time:${NOW}`);
    expect(dateCalls).toContainEqual([NOW, "time"]);
    expect(dateCalls).toContainEqual([resetMs, "monthDayTime"]);

    const fallback = helpers.buildComposerPillView(base);
    const fallbackBucket = fallback.rows.find((row: any) => row.id === "bucket-0");
    expect("percentText" in fallbackBucket).toBe(false);
    expect(fallbackBucket.percent).toBe(82);
    expect("detail" in fallbackBucket).toBe(false);
    expect(fallbackBucket.resetBrief).toBe("16 Nov 22:13");
    expect(fallback.rows.find((row: any) => row.id === "quota").detail).toBe("Updated 22:13");

    const throwing = helpers.buildComposerPillView({
      ...base,
      formatDate: () => {
        throw new Error("no i18n");
      },
      formatPercent: () => {
        throw new Error("no i18n");
      },
    });
    expect(throwing.rows.find((row: any) => row.id === "bucket-0").resetBrief).toBe("16 Nov 22:13");
    expect(throwing.rows.find((row: any) => row.id === "quota").detail).toBe("Updated 22:13");
    }
    {
      const clockView = helpers.buildComposerPillView({
        providerID: PROVIDER_ID,
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
        nowMs: NOW,
        quotaUpdatedAt: NOW,
        utcOffset: () => 7 * 3600,
        actions: { showStatus() {}, showVerboseStatus() {}, showQuota() {}, refreshSession() {} },
      });
      expect(clockView.rows.find((row: any) => row.id === "quota")).toMatchObject({ detail: "Updated 05:13", color: "text-weaker" });
    }
  });

  test("buildComposerPillCapsule and buildComposerPillView keep capsule parity and call utcOffset(nowMs) once across buckets", () => {
    const hour = 60 * 60 * 1000;
    const entries = [
      { name: "gemini-5h", label: "Gemini 5h", percentRemaining: 5, resetTimeIso: new Date(NOW + 4 * hour).toISOString() },
      { name: "gemini-weekly", label: "Gemini Weekly", percentRemaining: 40, resetTimeIso: new Date(NOW + 2 * 24 * hour).toISOString() },
    ];
    const input = {
      providerID: PROVIDER_ID,
      modelID: "gemini-2.5-pro",
      entries,
      nowMs: NOW,
      idleIcon: "antigravity",
    };
    const capsule = helpers.buildComposerPillCapsule(input);
    const nowOffsetCalls: number[] = [];
    const view = helpers.buildComposerPillView({
      ...input,
      quotaUpdatedAt: NOW,
      utcOffset: (ms: number) => {
        if (ms === NOW) nowOffsetCalls.push(ms);
        return 0;
      },
    });
    const { rows: _rows, ...viewCapsule } = view;
    expect(capsule).toEqual(viewCapsule);
    expect(nowOffsetCalls).toHaveLength(1);
  });
});

const SECTION_TITLES = [
  "Desktop & TUI",
  "Updates",
  "Integrations & Sign-in",
  "Code Mode",
  "MCP Forwarding",
  "Quota Bridge",
];

const COOLDOWN_MESSAGE = "Antigravity cooldown active.";
const TOS_MESSAGE = "Antigravity access is disabled on this account for a Terms of Service violation.";

type HarnessOptions = NonNullable<Parameters<typeof createRuneHarness>[0]>;

function createHarness(options: HarnessOptions = {}) {
  const harness = createRuneHarness(options);
  harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
  harness.rpcHandlers.set("quota", async () => rpcOutput({ entries: [quotaEntry()], text: "" }));
  return harness;
}

async function boot(harness: RuneHarness) {
  harness.boot();
  await flushMicrotasks();
  return harness;
}

async function bootWithSettings(settings: Record<string, any> = {}) {
  return bootQuotaHarness({ settings, routeSession: false });
}

function pollDelays(harness: RuneHarness) {
  return harness.taskHandles.filter((handle) => isPollDelayHandle(handle));
}

function activePollDelays(harness: RuneHarness) {
  return pollDelays(harness).filter((handle) => !handle.cancelled && !handle.fired);
}

function routeSession(harness: RuneHarness, id = "s2", overrides: Record<string, any> = {}) {
  const session = { id, providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws", ...overrides };
  harness.sessions.routed = session;
  harness.sessions.byId.set(id, session);
  return session;
}

function emitState(harness: RuneHarness, kind: "none" | "cooldown" | "tos_disabled", extra: Record<string, any> = {}) {
  const state =
    kind === "none"
      ? { kind }
      : kind === "cooldown"
        ? { kind, untilMs: NOW + 45000, message: COOLDOWN_MESSAGE, ...extra }
        : { kind, message: TOS_MESSAGE, ...extra };
  harness.emit("rpc.agy-client.state_changed", state);
}

function assertServerChangeClearsState(harness: RuneHarness, pill: any, serverKey: string, sessionId = "s2") {
  expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
    quotaServerKey: serverKey,
    quotaEntries: [],
    block: { kind: "none" },
    alert: "",
  });
  expect(collectNodes(pill.renderMenu(harness.view, { sessionId })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);
}

async function bootTransientRetryHarness() {
  const harness = createHarness();
  let transient = false;
  const transientError = { type: "rpc.plugin", message: "RPC is unavailable: agy-client" };
  const failWhenTransient = async () => {
    if (transient) throw transientError;
    return rpcOutput(settingsPayload());
  };
  harness.rpcHandlers.set("getSettings", failWhenTransient);
  harness.rpcHandlers.set("quota", async () => {
    if (transient) throw transientError;
    return rpcOutput({ entries: [quotaEntry()], text: "" });
  });
  routeSession(harness, "s2");
  await boot(harness);
  return { harness, transientError, setTransient: (value: boolean) => { transient = value; } };
}

function mcpServer(name: string) {
  return {
    name,
    type: "local",
    status: "connected",
    codeModeEligible: true,
    forwardEligible: true,
    disabled: false,
    codemode: true,
  };
}

function pluginOptions(version = "9.9.9", outdated = true) {
  return {
    pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
    checkedPluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client", version, ...(outdated ? { outdated: true } : {}) } }],
  };
}

function lastInput(harness: RuneHarness, method: string) {
  return harness.rpcCalls.filter((call) => call.method === method).at(-1)?.input;
}

describe("Rune host runtime", () => {
  test("registers the Antigravity SettingsPage with all six sections", async () => {
    const harness = await bootWithSettings();

    expect(harness.rpcCalls[0]).toEqual({
      rpcId: "agy-client",
      method: "getSettings",
      input: {},
      options: { timeout: 30 },
    });
    expect(harness.settingsPages).toHaveLength(1);
    const page = harness.settingsPages[0];
    expect(page.id).toBe("antigravity");
    expect(page.title).toBe("Antigravity");
    expect(page.icon).toBe("antigravity");
    expect(page.entries).toBeUndefined();

    const titles = collectNodes(page.render(harness.view))
      .filter((node) => node.type === "settingsList")
      .map((node) => node.props.title);
    expect(titles).toEqual(SECTION_TITLES);
  });

  test("manifest contract sync: plugin.toml version and settings_search ids match package.json and rendered rows", async () => {
    const harness = await bootWithSettings();
    const manifestText = readFileSync(path.join(runeDir, "plugin.toml"), "utf8");
    expect(readTomlString(manifestText, "version")).toBe(packageJson.version);
    const guiExport = packageJson.exports["./gui-experimental"];
    expect(guiExport).toBeDefined();
    expect(existsSync(path.resolve(repoRoot, guiExport))).toBe(true);
    const manifestIds = settingsSearchEntries(manifestText)
      .filter((entry) => entry.id !== "antigravity")
      .map((entry) => entry.id)
      .sort();
    const renderedIds = collectNodes(harness.settingsPages[0].render(harness.view))
      .filter((node) => node.type === "settingsRow" && typeof node.props.id === "string")
      .map((node) => node.props.id)
      .sort();
    expect(renderedIds).toEqual([...manifestIds, "agy-codemode-mcp-empty", "agy-mcp-forward-empty"].sort());
  });

  test("settings MCP rows render through ui.each for both scopes", async () => {
    const fsServer = mcpServer("fs");
    const harness = await bootWithSettings({ availableMcpServers: [fsServer] });
    harness.rpcHandlers.set("updateSettings", async () => rpcOutput(settingsPayload({ availableMcpServers: [fsServer] })));
    const page = harness.settingsPages[0];
    const tree = page.render(harness.view);
    const rows = collectNodes(tree).filter(
      (node) => node.type === "settingsRow" && typeof node.props.key === "string" && node.props.key.startsWith("agy-mcp-"),
    );
    expect(rows.map((node) => node.props.key)).toEqual(["agy-mcp-codeMode-fs", "agy-mcp-mcpForward-fs"]);

    const nodes = collectNodes(tree);
    const codeModeSwitch = findByKey(tree, "agy-mcp-codeMode-fs-switch");
    expect(codeModeSwitch.type).toBe("switch");
    expect(codeModeSwitch.props).toMatchObject({ checked: true, disabled: false });
    const forwardSwitch = findByKey(tree, "agy-mcp-mcpForward-fs-switch");
    expect(forwardSwitch.type).toBe("switch");
    expect(forwardSwitch.props).toMatchObject({ checked: false, disabled: false });
    // No Default/Allow/Deny select remains for MCP servers.
    expect(nodes.filter((node) => node.type === "select" && typeof node.props.key === "string" && node.props.key.startsWith("agy-mcp-"))).toEqual([]);
    expect(collectNodes(tree).some((node) => node.type === "select" && JSON.stringify(node.props.options ?? []).includes('"Default"'))).toBe(false);

    codeModeSwitch.props.onChange({ checked: false });
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ codeMode: { mcpAllow: [], mcpDeny: ["fs"] } });

    findByKey(page.render(harness.view), "agy-mcp-mcpForward-fs-switch").props.onChange({ checked: true });
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ mcpForward: { allow: ["fs"], deny: [] } });
  });

  test("settings MCP row memoization never applies stale allow/deny lists", async () => {
    const fsServer = mcpServer("fs");
    const ghServer = mcpServer("gh");
    const harness = await bootWithSettings({ availableMcpServers: [fsServer, ghServer] });
    let codeMode = { mcpAllow: [] as string[], mcpDeny: [] as string[] };
    harness.rpcHandlers.set("updateSettings", async (input: any) => {
      codeMode = {
        mcpAllow: input?.codeMode?.mcpAllow ?? codeMode.mcpAllow,
        mcpDeny: input?.codeMode?.mcpDeny ?? codeMode.mcpDeny,
      };
      return rpcOutput(settingsPayload({ availableMcpServers: [fsServer, ghServer], effective: { codeMode } }));
    });
    const page = harness.settingsPages[0];
    findByKey(page.render(harness.view), "agy-mcp-codeMode-fs-switch").props.onChange({ checked: false });
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ codeMode: { mcpAllow: [], mcpDeny: ["fs"] } });

    const secondTree = page.render(harness.view);
    expect(findByKey(secondTree, "agy-mcp-codeMode-fs-switch").props.checked).toBe(false);
    findByKey(secondTree, "agy-mcp-codeMode-gh-switch").props.onChange({ checked: false });
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ codeMode: { mcpAllow: [], mcpDeny: ["fs", "gh"] } });

    const thirdTree = page.render(harness.view);
    expect(findByKey(thirdTree, "agy-mcp-codeMode-fs-switch").props.checked).toBe(false);
    expect(findByKey(thirdTree, "agy-mcp-codeMode-gh-switch").props.checked).toBe(false);
  });

  test("settings MCP switches remove stale servers, show the custom-list banner, and allow all servers", async () => {
    const fsServer = mcpServer("fs");
    const custom = {
      availableMcpServers: [fsServer],
      effective: { codeMode: { enabled: true, mcpAllow: ["fs", "ghost"], mcpDeny: ["blocked-ghost"] } },
    };

    const bannerHarness = await bootWithSettings(custom);
    bannerHarness.rpcHandlers.set("updateSettings", async () => rpcOutput(settingsPayload()));
    const bannerPage = bannerHarness.settingsPages[0];
    const bannerTree = bannerPage.render(bannerHarness.view);
    const bannerRow = collectNodes(bannerTree).find((node) => node.type === "settingsRow" && node.props.id === "agy-codemode-allowlist");
    expect(bannerRow?.props).toMatchObject({ title: "Custom server list active" });
    const allowAll = findByKey(bannerTree, "agy-codemode-allow-all");
    expect(allowAll.props).toMatchObject({ text: "Allow all servers" });
    allowAll.props.onPress();
    await flushMicrotasks();
    expect(lastInput(bannerHarness, "updateSettings")).toEqual({ codeMode: { mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: false } });

    const staleHarness = await bootWithSettings(custom);
    staleHarness.rpcHandlers.set("updateSettings", async () => rpcOutput(settingsPayload()));
    const staleTree = staleHarness.settingsPages[0].render(staleHarness.view);
    expect(findByKey(staleTree, "agy-mcp-codeMode-ghost-remove").props).toMatchObject({ text: "Remove" });
    expect(findByKey(staleTree, "agy-mcp-codeMode-blocked-ghost-remove")).toBeDefined();
    findByKey(staleTree, "agy-mcp-codeMode-ghost-remove").props.onPress();
    await flushMicrotasks();
    expect(lastInput(staleHarness, "updateSettings")).toEqual({ codeMode: { mcpAllow: ["fs"], mcpDeny: ["blocked-ghost"], mcpAllowlistOnly: true } });

    const toggleHarness = await bootWithSettings(custom);
    toggleHarness.rpcHandlers.set("updateSettings", async () => rpcOutput(settingsPayload()));
    findByKey(toggleHarness.settingsPages[0].render(toggleHarness.view), "agy-mcp-codeMode-fs-switch").props.onChange({ checked: false });
    await flushMicrotasks();
    expect(lastInput(toggleHarness, "updateSettings")).toEqual({ codeMode: { mcpAllow: ["ghost"], mcpDeny: ["blocked-ghost", "fs"], mcpAllowlistOnly: true } });

    // Without an explicit allowlist there is no banner row.
    const normalHarness = await bootWithSettings({ availableMcpServers: [fsServer] });
    const normalNodes = collectNodes(normalHarness.settingsPages[0].render(normalHarness.view));
    expect(normalNodes.some((node) => node.props?.id === "agy-codemode-allowlist")).toBe(false);
    expect(normalNodes.some((node) => node.props?.key === "agy-codemode-allow-all")).toBe(false);
  });

  test("removing the last allowed Code Mode server keeps the others off until Allow all servers", async () => {
    let availableMcpServers = [mcpServer("fs"), mcpServer("gh")];
    let codeMode: Record<string, any> = { enabled: true, mcpAllow: ["fs"], mcpDeny: [] };
    const harness = await bootWithSettings({ availableMcpServers, effective: { codeMode } });
    harness.rpcHandlers.set("updateSettings", async (input: any) => {
      codeMode = { ...codeMode, ...input.codeMode };
      return rpcOutput(settingsPayload({ availableMcpServers, effective: { codeMode } }));
    });
    const page = harness.settingsPages[0];
    findByKey(page.render(harness.view), "agy-mcp-codeMode-fs-switch").props.onChange({ checked: false });
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ codeMode: { mcpAllow: [], mcpDeny: ["fs"], mcpAllowlistOnly: true } });

    const emptied = page.render(harness.view);
    expect(findByKey(emptied, "agy-mcp-codeMode-gh-switch").props.checked).toBe(false);
    expect(collectNodes(emptied).some((node) => String(node.props?.key ?? "").includes("opencode-plugin-tools"))).toBe(false);
    expect(collectNodes(emptied).some((node) => node.props?.id === "agy-codemode-allowlist")).toBe(true);

    availableMcpServers = [...availableMcpServers, mcpServer("added-later")];
    findByKey(emptied, "agy-mcp-codeMode-gh-switch").props.onChange({ checked: true });
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ codeMode: { mcpAllow: ["gh"], mcpDeny: ["fs"], mcpAllowlistOnly: true } });
    const regrown = page.render(harness.view);
    expect(findByKey(regrown, "agy-mcp-codeMode-gh-switch").props.checked).toBe(true);
    expect(findByKey(regrown, "agy-mcp-codeMode-added-later-switch").props.checked).toBe(false);

    findByKey(regrown, "agy-codemode-allow-all").props.onPress();
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ codeMode: { mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: false } });
    const reopened = page.render(harness.view);
    expect(findByKey(reopened, "agy-mcp-codeMode-fs-switch").props.checked).toBe(true);
    expect(findByKey(reopened, "agy-mcp-codeMode-gh-switch").props.checked).toBe(true);
    expect(findByKey(reopened, "agy-mcp-codeMode-added-later-switch").props.checked).toBe(true);
    expect(collectNodes(reopened).some((node) => node.props?.id === "agy-codemode-allowlist")).toBe(false);
  });

  test("Code Mode allowlist banner persists after removing a stale-only entry with no known servers", async () => {
    let codeMode: Record<string, any> = { enabled: true, mcpAllow: ["ghost"], mcpDeny: [] };
    const harness = await bootWithSettings({ availableMcpServers: [], effective: { codeMode } });
    harness.rpcHandlers.set("updateSettings", async (input: any) => {
      codeMode = { ...codeMode, ...input.codeMode };
      return rpcOutput(settingsPayload({ availableMcpServers: [], effective: { codeMode } }));
    });
    const page = harness.settingsPages[0];
    findByKey(page.render(harness.view), "agy-mcp-codeMode-ghost-remove").props.onPress();
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ codeMode: { mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: true } });
    const ids = collectNodes(page.render(harness.view)).map((node) => node.props?.id);
    expect(ids).toContain("agy-codemode-allowlist");
    expect(ids).toContain("agy-codemode-mcp-empty");
  });

  test("settings select rows show dynamic descriptions for the effective value", async () => {
    const harness = await bootWithSettings({
      effective: {
        gui: { quotaPill: "always" },
        tui: { quotaIndicator: true },
        authMethod: "oauth-personal",
      },
    });
    const page = harness.settingsPages[0];
    const descriptionFor = (tree: any, id: string) =>
      collectNodes(tree).find((node) => node.type === "settingsRow" && node.props.id === id)?.props.description;

    let tree = page.render(harness.view);
    expect(descriptionFor(tree, "agy-gui-quota-pill")).toBe("Show the quota pill for all models.");
    expect(descriptionFor(tree, "agy-tui-quota-indicator")).toBe("Show the quota badge in the footer even when opencode-quota is active.");
    expect(descriptionFor(tree, "agy-bridge-auth-method")).toBe(
      "Sign in with a personal, Work, or Enterprise Google account when no account is connected in OpenCode.",
    );

    harness.emit(
      "rpc.agy-client.settings_changed",
      settingsPayload({
        effective: {
          gui: { quotaPill: "off" },
          tui: { quotaIndicator: false },
          authMethod: "agent-platform",
        },
      }),
    );
    await flushMicrotasks();

    tree = page.render(harness.view);
    expect(descriptionFor(tree, "agy-gui-quota-pill")).toBe("Hide the quota pill.");
    expect(descriptionFor(tree, "agy-tui-quota-indicator")).toBe("Hide the quota badge in the footer.");
    expect(descriptionFor(tree, "agy-bridge-auth-method")).toBe(
      "Sign in with Google Cloud Vertex AI / Agent Platform when no account is connected in OpenCode.",
    );
  });

  test("settings switches mutate through updateSettings", async () => {
    const harness = createHarness();
    let payload = settingsPayload();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(payload));
    harness.rpcHandlers.set("updateSettings", async (input: any) => {
      payload = settingsPayload({ effective: { gui: { quotaPill: input.gui.quotaPill } }, overrides: { gui: { quotaPill: input.gui.quotaPill } } });
      return rpcOutput(payload);
    });
    await boot(harness);
    const page = harness.settingsPages[0];

    const select = findByKey(page.render(harness.view), "agy-gui-quota-pill-select");
    expect(select.props.value).toBe("auto");
    expect(select.props.options).toEqual([
      { value: "auto", label: "Auto" },
      { value: "always", label: "Always" },
      { value: "off", label: "Off" },
    ]);
    select.props.onChange({ value: "off" });
    await flushMicrotasks();

    expect(lastInput(harness, "updateSettings")).toEqual({ gui: { quotaPill: "off" } });
    expect(findByKey(page.render(harness.view), "agy-gui-quota-pill-select").props.value).toBe("off");
    expect(findByKey(page.render(harness.view), "agy-tui-sidebar-switch").props.checked).toBe(true);
  });

  test("quota bridge port and token controls validate, save, and clear", async () => {
    const harness = await bootWithSettings({
      overrides: { quotaBridge: { hasTokenOverride: true } },
      quotaBridgeToken: { configured: true, source: "storage", readOnly: false, masked: "abcd…wxyz" },
      quotaBridgePort: { port: 8123, source: "storage", readOnly: false },
    });
    harness.rpcHandlers.set("updateSettings", async () =>
      rpcOutput(
        settingsPayload({
          overrides: { quotaBridge: { hasTokenOverride: true } },
          quotaBridgeToken: { configured: true, source: "storage", readOnly: false, masked: "abcd…wxyz" },
          quotaBridgePort: { port: 8123, source: "storage", readOnly: false },
        }),
      ),
    );
    const page = harness.settingsPages[0];

    const portField = findByKey(page.render(harness.view), "agy-quota-bridge-port-field");
    expect(portField.props.editor.Text()).toBe("8123");

    portField.props.editor.SetText("70000");
    findByKey(page.render(harness.view), "agy-quota-bridge-port-save").props.onPress();
    await flushMicrotasks();
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity Settings", "Enter a whole number from 1 to 65535, or leave empty (or 0) for automatic."] });
    expect(harness.rpcCalls.filter((call) => call.method === "updateSettings")).toHaveLength(0);

    portField.props.editor.SetText("8080");
    findByKey(page.render(harness.view), "agy-quota-bridge-port-save").props.onPress();
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ quotaBridge: { port: 8080 } });
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity", "Quota bridge port saved."] });

    portField.props.editor.SetText("0");
    findByKey(page.render(harness.view), "agy-quota-bridge-port-save").props.onPress();
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ quotaBridge: { port: null } });
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity", "Quota bridge port set to automatic."] });

    const tokenField = findByKey(page.render(harness.view), "agy-quota-bridge-token-field");
    tokenField.props.editor.SetText("short");
    findByKey(page.render(harness.view), "agy-quota-bridge-token-save").props.onPress();
    await flushMicrotasks();
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity Settings", "Quota bridge token must be at least 32 characters."] });

    const token = "t".repeat(40);
    tokenField.props.editor.SetText(token);
    findByKey(page.render(harness.view), "agy-quota-bridge-token-save").props.onPress();
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ quotaBridge: { token } });
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity", "Quota bridge token saved."] });
    expect(tokenField.props.editor.Text()).toBe("");

    findByKey(page.render(harness.view), "agy-quota-bridge-token-clear").props.onPress();
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ quotaBridge: { token: null } });
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity", "Quota bridge token cleared."] });
  });

  test("quota bridge port is empty with Automatic placeholder and Save disabled when automatic, enabled when clearing a saved port", async () => {
    const automatic = await bootWithSettings();
    const automaticPage = automatic.settingsPages[0];
    const automaticField = findByKey(automaticPage.render(automatic.view), "agy-quota-bridge-port-field");
    expect(automaticField.props.editor.Text()).toBe("");
    expect(automaticField.props.placeholder).toBe("Automatic");
    expect(findByKey(automaticPage.render(automatic.view), "agy-quota-bridge-port-save").props.disabled).toBe(true);

    automaticField.props.editor.SetText("8080");
    expect(findByKey(automaticPage.render(automatic.view), "agy-quota-bridge-port-save").props.disabled).toBe(false);

    automaticField.props.editor.SetText("");
    expect(findByKey(automaticPage.render(automatic.view), "agy-quota-bridge-port-save").props.disabled).toBe(true);
    findByKey(automaticPage.render(automatic.view), "agy-quota-bridge-port-save").props.onPress();
    await flushMicrotasks();
    expect(automatic.rpcCalls.filter((call) => call.method === "updateSettings")).toHaveLength(0);

    const saved = await bootWithSettings({
      quotaBridgePort: { port: 8123, source: "storage", readOnly: false },
    });
    saved.rpcHandlers.set("updateSettings", async () =>
      rpcOutput(settingsPayload({ quotaBridgePort: { port: 0, source: "default", readOnly: false } })),
    );
    const savedPage = saved.settingsPages[0];
    const savedField = findByKey(savedPage.render(saved.view), "agy-quota-bridge-port-field");
    expect(savedField.props.editor.Text()).toBe("8123");
    expect(findByKey(savedPage.render(saved.view), "agy-quota-bridge-port-save").props.disabled).toBe(false);

    savedField.props.editor.SetText("");
    expect(findByKey(savedPage.render(saved.view), "agy-quota-bridge-port-save").props.disabled).toBe(false);
    findByKey(savedPage.render(saved.view), "agy-quota-bridge-port-save").props.onPress();
    await flushMicrotasks();
    expect(lastInput(saved, "updateSettings")).toEqual({ quotaBridge: { port: null } });
    expect(saved.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity", "Quota bridge port set to automatic."] });
  });

  test("Quota Bridge inputs show inline validation text while their value is invalid", async () => {
    const harness = await bootWithSettings({
      quotaBridgeToken: { configured: true, source: "storage", readOnly: false, masked: "abcd\u2026wxyz" },
      quotaBridgePort: { port: 8123, source: "storage", readOnly: false },
    });
    const page = harness.settingsPages[0];
    const texts = (tree: any) =>
      collectNodes(tree)
        .filter((node) => node.type === "text")
        .map((node) => node.props.text);
    const portMessage = "Enter a whole number from 1 to 65535, or leave empty (or 0) for automatic.";
    const tokenShortMessage = "Quota bridge token must be at least 32 characters.";
    const tokenWhitespaceMessage = "Remove spaces or whitespace at the start or end of the token.";

    expect(texts(page.render(harness.view))).not.toContain(portMessage);
    findByKey(page.render(harness.view), "agy-quota-bridge-port-field").props.editor.SetText("70000");
    expect(findByKey(page.render(harness.view), "agy-quota-bridge-port-field").props.invalid).toBe(true);
    expect(texts(page.render(harness.view))).toContain(portMessage);

    findByKey(page.render(harness.view), "agy-quota-bridge-port-field").props.editor.SetText("8080");
    expect(findByKey(page.render(harness.view), "agy-quota-bridge-port-field").props.invalid).toBe(false);
    expect(texts(page.render(harness.view))).not.toContain(portMessage);

    const tokenField = findByKey(page.render(harness.view), "agy-quota-bridge-token-field");
    tokenField.props.editor.SetText("short");
    expect(texts(page.render(harness.view))).toContain(tokenShortMessage);

    tokenField.props.editor.SetText(" padded-token-value-that-is-long-enough ");
    expect(texts(page.render(harness.view))).toContain(tokenWhitespaceMessage);

    tokenField.props.editor.SetText("t".repeat(40));
    const validTexts = texts(page.render(harness.view));
    expect(validTexts).not.toContain(tokenShortMessage);
    expect(validTexts).not.toContain(tokenWhitespaceMessage);
  });

  test("token save and clear keep the draft when the settings RPC fails", async () => {
    const harness = await bootWithSettings({
      overrides: { quotaBridge: { hasTokenOverride: true } },
      quotaBridgeToken: { configured: true, source: "storage", readOnly: false, masked: "abcd\u2026wxyz" },
    });
    harness.rpcHandlers.set("updateSettings", async () => {
      throw { type: "settings_error", data: { code: "storage_failed", message: "Settings storage is unavailable." } };
    });
    const page = harness.settingsPages[0];
    const tokenField = findByKey(page.render(harness.view), "agy-quota-bridge-token-field");
    const token = "t".repeat(40);

    tokenField.props.editor.SetText(token);
    findByKey(page.render(harness.view), "agy-quota-bridge-token-save").props.onPress();
    await flushMicrotasks();
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity Settings", "Settings storage is unavailable."] });
    expect(tokenField.props.editor.Text()).toBe(token);

    findByKey(page.render(harness.view), "agy-quota-bridge-token-clear").props.onPress();
    await flushMicrotasks();
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity Settings", "Settings storage is unavailable."] });
    expect(tokenField.props.editor.Text()).toBe(token);
  });

  test("state_changed toasts once per block transition and refreshes quota on clear", async () => {
    const harness = await bootQuotaHarness({ quota: { entries: [quotaEntry()], text: "raw quota text" } });

    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    const toastCount = harness.toasts.length;

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    expect(harness.toasts).toHaveLength(toastCount);

    emitState(harness, "cooldown");
    expect(harness.toasts).toHaveLength(toastCount + 1);
    expect(harness.toasts.at(-1)).toEqual({ level: "info", args: ["Antigravity paused", "Antigravity requests and quota checks are paused during cooldown."] });
    const blockedCalls = quotaCalls();

    emitState(harness, "cooldown", { untilMs: NOW + 30000 });
    expect(harness.toasts).toHaveLength(toastCount + 1);
    expect(quotaCalls()).toBe(blockedCalls);

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    await flushMicrotasks();
    expect(harness.toasts).toHaveLength(toastCount + 2);
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity resumed", "Antigravity requests and quota checks are active again."] });
    expect(quotaCalls()).toBe(blockedCalls + 1);

    emitState(harness, "tos_disabled");
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity paused", "Google disabled Antigravity on this account for a Terms of Service violation. Switch accounts with /connect or check /agy-status."] });
    expect(quotaCalls()).toBe(blockedCalls + 1);
  });

  test("running quota opens the quota dialog and clears loading when quota_updated arrives in flight", async () => {
    let quotaCalls = 0;
    let resolveQuota: ((value: any) => void) | undefined;
    const harness = await bootQuotaHarness({
      quota: () => {
        quotaCalls += 1;
        if (quotaCalls === 1) return { entries: [], text: "initial quota text" };
        return new Promise((resolve) => { resolveQuota = resolve; });
      },
    });

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY");

    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(resolveQuota).toBeDefined();
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY …");

    harness.emit("rpc.agy-client.quota_updated", {
      entries: [],
      updatedAt: NOW + 1000,
    });
    resolveQuota?.({
      entries: [quotaEntry("claude", "Claude", 40, { resetTimeIso: new Date(NOW + 2 * 60 * 60 * 1000).toISOString() })],
      text: "raw quota text",
    });
    await flushMicrotasks();

    const quotaDialog = harness.dialogOpens.at(-1);
    expect(quotaDialog?.id).toBe("quota");
    expect(quotaDialog?.data.text).toContain("Claude");
    expect(quotaDialog?.data.text).toContain("40%");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY");
  });

  test("refreshQuota fires changed once on success and once on error", async () => {
    let quotaCalls = 0;
    const harness = await bootQuotaHarness({
      quota: () => {
        quotaCalls += 1;
        if (quotaCalls === 1) return { entries: [quotaEntry()], text: "" };
        if (quotaCalls === 2) return { entries: [quotaEntry(undefined, undefined, 50)], text: "" };
        throw { message: "Quota request failed." };
      },
    });

    const pill = harness.composerPills[0];
    const clickRefreshQuota = () => {
      const menu = pill.renderMenu(harness.view, { sessionId: "s2" });
      findByKey(menu, "agy-pill-action-quota").props.onPress();
    };

    const firesBeforeSuccess = harness.signalFires();
    clickRefreshQuota();
    await flushMicrotasks();
    expect(quotaCalls).toBe(2);
    expect(harness.signalFires() - firesBeforeSuccess).toBe(2);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 50%");

    const firesBeforeError = harness.signalFires();
    clickRefreshQuota();
    await flushMicrotasks();
    expect(quotaCalls).toBe(3);
    expect(harness.signalFires() - firesBeforeError).toBe(2);
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity Quota", "Quota request failed."] });
    const errorMenu = pill.renderMenu(harness.view, { sessionId: "s2" });
    expect(collectNodes(errorMenu).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(true);
  });

  test("manual Refresh quota click shows updated feedback, keeps the popover open, fires quotaChanged twice, and clears after the 2.5s delay", async () => {
    let quotaCalls = 0;
    let resolveQuota: ((value: any) => void) | undefined;
    const harness = await bootQuotaHarness({
      quota: () => {
        quotaCalls += 1;
        if (quotaCalls === 1) return { entries: [quotaEntry()], text: "" };
        return new Promise((resolve) => { resolveQuota = resolve; });
      },
    });

    const pill = harness.composerPills[0];
    const firesBefore = harness.signalFires();
    const handlesBefore = harness.taskHandles.length;
    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    expect(resolveQuota).toBeDefined();
    expect(harness.popoverCloses).toEqual([]);

    const rowTexts = (menu: any) => collectNodes(findByKey(menu, "agy-pill-action-quota")).filter((n) => n.type === "text").map((n) => n.props.text);
    expect(rowTexts(pill.renderMenu(harness.view, { sessionId: "s2" }))).toContain("Refreshing…");

    resolveQuota?.({ entries: [quotaEntry(undefined, undefined, 60)], text: "" });
    await flushMicrotasks();
    expect(harness.signalFires() - firesBefore).toBe(2);
    expect(harness.popoverCloses).toEqual([]);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 60%");
    expect("rows" in pill.show({ sessionId: "s2" })).toBe(false);
    expect(rowTexts(pill.renderMenu(harness.view, { sessionId: "s2" }))).toContain("Updated");

    const feedbackHandle = (harness.taskHandles as any[]).slice(handlesBefore).find((handle) => typeof handle.run === "function" && handle.seconds === 2.5);
    expect(feedbackHandle).toBeDefined();
    expect(feedbackHandle.cancelled).toBe(false);

    const firesBeforeClear = harness.signalFires();
    feedbackHandle.run();
    expect(harness.signalFires() - firesBeforeClear).toBe(1);
    expect(rowTexts(pill.renderMenu(harness.view, { sessionId: "s2" }))).toContain("Updated 22:13");
  });

  test("manual Refresh quota click shows updated feedback when quota_updated SSE arrives before the RPC resolves", async () => {
    let quotaCalls = 0;
    let resolveQuota: ((value: any) => void) | undefined;
    const harness = await bootQuotaHarness({
      quota: () => {
        quotaCalls += 1;
        if (quotaCalls === 1) return { entries: [quotaEntry()], text: "" };
        return new Promise((resolve) => { resolveQuota = resolve; });
      },
    });

    const pill = harness.composerPills[0];
    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    expect(resolveQuota).toBeDefined();

    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry("claude", "Claude", 55)], updatedAt: NOW + 1000 });
    resolveQuota?.({ entries: [quotaEntry(undefined, undefined, 60)], text: "" });
    await flushMicrotasks();

    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 55%");
    const quotaNode = findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota");
    const quotaTexts = collectNodes(quotaNode).filter((n) => n.type === "text");
    expect(quotaTexts.some((n) => n.props.text === "Updated" && n.props.color === "status-success")).toBe(true);
  });

  test("manual Refresh quota click during an active cooldown shows an info toast without issuing a quota RPC", async () => {
    const harness = await bootQuotaHarness();

    emitState(harness, "cooldown");
    await flushMicrotasks();
    const quotaCallsBefore = harness.rpcCalls.filter((call) => call.method === "quota").length;
    const toastCountBefore = harness.toasts.length;
    const handlesBefore = harness.taskHandles.length;
    const pill = harness.composerPills[0];
    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();

    expect(harness.rpcCalls.filter((call) => call.method === "quota")).toHaveLength(quotaCallsBefore);
    expect(harness.taskHandles).toHaveLength(handlesBefore);
    expect(harness.toasts.slice(toastCountBefore)).toEqual([{ level: "info", args: ["Antigravity Quota", "Antigravity cooldown active."] }]);
    const quotaNode = findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota");
    const quotaTexts = collectNodes(quotaNode).filter((n) => n.type === "text");
    expect(quotaTexts.some((n) => n.props.text === "Updated 22:13" && n.props.color === "text-weaker")).toBe(true);
  });

  test("disposing while updated feedback is active cancels the 2.5s delay timer cleanly", async () => {
    const harness = await bootQuotaHarness();

    const pill = harness.composerPills[0];
    const handlesBefore = harness.taskHandles.length;
    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    const activeTexts = collectNodes(findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota")).filter((n) => n.type === "text");
    expect(activeTexts.some((n) => n.props.text === "Updated" && n.props.color === "status-success")).toBe(true);

    const feedbackHandle = (harness.taskHandles as any[]).slice(handlesBefore).find((handle) => typeof handle.run === "function" && handle.seconds === 2.5);
    expect(feedbackHandle).toBeDefined();
    expect(feedbackHandle.cancelled).toBe(false);

    const firesBeforeDispose = harness.signalFires();
    harness.dispose();
    expect(feedbackHandle.cancelled).toBe(true);
    feedbackHandle.run();
    expect(harness.signalFires()).toBe(firesBeforeDispose);
    const afterTexts = collectNodes(findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota")).filter((n) => n.type === "text");
    expect(afterTexts.some((n) => n.props.text === "Updated 22:13" && n.props.color === "text-weaker")).toBe(true);
  });

  test("onQuotaUpdated binds pushed quota to the routed agy-client session when quotaSessionId is empty", async () => {
    const harness = await bootQuotaHarness({ quota: { entries: [], text: "" }, routeSession: false });

    emitState(harness, "cooldown");
    expect(harness.storeMemory("agy-quota-state-v1").quotaSessionId).toBe("");
    harness.dispose();

    routeSession(harness, "s2");
    await boot(harness);
    expect(harness.rpcCalls.filter((call) => call.method === "quota")).toHaveLength(0);
    expect(harness.storeMemory("agy-quota-state-v1").quotaSessionId).toBe("");

    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry("claude", "Claude", 55)], updatedAt: NOW + 1000 });

    const pillComp = harness.composerPills.at(-1);
    const pill = pillComp.show({ sessionId: "s2" });
    expect(pill.label).toBe("AGY 55%");
    const menu = pillComp.renderMenu(harness.view, { sessionId: "s2" });
    expect(collectNodes(menu).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);
    expect(collectNodes(findByKey(menu, "agy-pill-row-top-bucket-0")).filter((n) => n.type === "text").map((n) => n.props.text)).toEqual(["Claude", "55%"]);
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({ quotaSessionId: "s2", quotaEntries: [{ name: "claude", label: "Claude", percentRemaining: 55 }], quotaUpdatedAt: NOW + 1000, block: { kind: "none" }, alert: "" });
  });

  test("running quota still shows the quota error toast when state_changed arrives before RPC failure", async () => {
    let quotaCalls = 0;
    let rejectQuota: ((err: any) => void) | undefined;
    const harness = await bootQuotaHarness({
      quota: () => {
        quotaCalls += 1;
        if (quotaCalls === 1) return { entries: [quotaEntry()], text: "initial quota text" };
        return new Promise((_resolve, reject) => { rejectQuota = reject; });
      },
    });
    const toastCount = harness.toasts.length;

    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(rejectQuota).toBeDefined();

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    rejectQuota?.({ type: "rpc.quota", message: "Quota RPC failed" });
    await flushMicrotasks();

    expect(harness.dialogOpens.some((dialog) => dialog.id === "quota")).toBe(false);
    expect(harness.toasts.slice(toastCount)).toEqual([{ level: "error", args: ["Antigravity Quota", "Quota RPC failed"] }]);
  });

  test("session_reset clears cached quota, toasts, and refreshes the active session", async () => {
    let percentRemaining = 82;
    const harness = await bootQuotaHarness({
      quota: () => ({ entries: [quotaEntry(undefined, undefined, percentRemaining)], text: "raw quota text" }),
    });

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    const toastCount = harness.toasts.length;

    harness.emit("rpc.agy-client.session_reset", { sessionID: "s9" });
    await flushMicrotasks();
    expect(harness.toasts).toHaveLength(toastCount);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");

    const quotaCalls = harness.rpcCalls.filter((call) => call.method === "quota").length;
    percentRemaining = 40;
    harness.emit("rpc.agy-client.session_reset", { sessionID: "s2" });
    await flushMicrotasks();
    expect(harness.toasts.at(-1)).toEqual({ level: "info", args: ["Antigravity", "Antigravity session refreshed. OpenCode keeps your chat history."] });
    expect(harness.rpcCalls.filter((call) => call.method === "quota").length).toBe(quotaCalls + 1);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 40%");

    harness.sessions.routed = undefined;
    harness.emit("rpc.agy-client.session_reset", { sessionID: "s2" });
    await flushMicrotasks();
    expect(harness.rpcCalls.filter((call) => call.method === "quota").length).toBe(quotaCalls + 1);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY");
  });

  test("copy failures report an error toast without a success toast", async () => {
    const harness = createHarness({ copyThrows: true });
    await boot(harness);

    const statusTree = harness.dialogs[0].render(harness.view, { data: { markdown: "# Status" } });
    findByKey(statusTree, "agy-status-dialog-copy").props.onPress();
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Copy failed", "Clipboard unavailable."] });
    expect(harness.toasts.some((toast) => toast.level === "info")).toBe(false);
    expect(harness.copied).toEqual([]);
  });

  test("the automatic update check requests the plugin list and update status", async () => {
    const harness = await bootQuotaHarness({ ...pluginOptions(), routeSession: false });

    const autoCheck = harness.taskHandles.find((handle: any) => typeof handle.run === "function") as any;
    expect(autoCheck.seconds).toBe(1.5);
    autoCheck.run();
    await flushMicrotasks();

    expect(harness.requestCalls).toEqual([
      { method: "GET", path: "/api/plugin", body: undefined, options: { timeout: 30 } },
      { method: "POST", path: "/api/plugin/check", body: { target: "opencode-agy-client" }, options: { timeout: 30 } },
    ]);
    expect(harness.toastShows).toHaveLength(1);
    expect(harness.toastShows[0].spec).toMatchObject({ title: "Antigravity Update Available", description: "Antigravity plugin update available (9.9.9).", variant: "default", duration: 10 });
    expect(harness.toastShows[0].spec.actions[0]).toMatchObject({ label: "Install update", variant: "primary" });
  });

  test("automatic update checks follow the effective setting and keep the stored preference in sync", async () => {
    const harness = await bootQuotaHarness({ ...pluginOptions("1.0.0", false), settings: { effective: { updates: { autoCheck: false } } }, routeSession: false });
    harness.rpcHandlers.set("updateSettings", async (input: any) => rpcOutput(settingsPayload({ effective: { updates: { autoCheck: input.updates.autoCheck } }, overrides: { updates: { autoCheck: input.updates.autoCheck } } })));

    expect(harness.storeValue("update-prefs")).toEqual({ autoCheck: false, lastCheckedAt: 0 });
    const autoCheckTask = harness.taskHandles.find((handle: any) => typeof handle.run === "function") as any;
    autoCheckTask.run();
    await flushMicrotasks();
    expect(harness.requestCalls).toEqual([]);

    harness.commands.find((command) => command.id === "update.auto").run();
    await flushMicrotasks();
    expect(lastInput(harness, "updateSettings")).toEqual({ updates: { autoCheck: true } });
    expect(harness.storeValue("update-prefs")).toEqual({ autoCheck: true, lastCheckedAt: 0 });

    autoCheckTask.run();
    await flushMicrotasks();
    expect(harness.requestCalls.map((call) => call.path)).toEqual(["/api/plugin", "/api/plugin/check"]);

    const pendingSnapshot = createHarness();
    pendingSnapshot.rpcHandlers.set("getSettings", () => new Promise(() => {}));
    await boot(pendingSnapshot);
    pendingSnapshot.commands.find((command) => command.id === "update.auto").run();
    await flushMicrotasks();
    expect(pendingSnapshot.storeValue("update-prefs")).toEqual({ autoCheck: false, lastCheckedAt: 0 });
    expect(pendingSnapshot.toasts.at(-1)).toEqual({ level: "info", args: ["Antigravity", "Automatic update checks are off."] });
  });

  test("reconnect reloads settings and refreshes quota once, and skips the quota refresh during a block", async () => {
    const harness = createHarness();
    routeSession(harness, "s2");
    await boot(harness);

    const getSettingsCalls = () => harness.rpcCalls.filter((call) => call.method === "getSettings").length;
    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    const baselineSettings = getSettingsCalls();
    const baselineQuota = quotaCalls();

    harness.setConnected(false);
    await flushMicrotasks();
    expect(getSettingsCalls()).toBe(baselineSettings);
    expect(quotaCalls()).toBe(baselineQuota);

    harness.setConnected(true);
    await flushMicrotasks();
    expect(getSettingsCalls()).toBe(baselineSettings + 1);
    expect(quotaCalls()).toBe(baselineQuota + 1);

    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 45000 });
    harness.setConnected(false);
    harness.setConnected(true);
    await flushMicrotasks();
    expect(getSettingsCalls()).toBe(baselineSettings + 2);
    expect(quotaCalls()).toBe(baselineQuota + 1);
  });

  test("a transient unavailable RPC on reconnect retries without error toasts and self-heals", async () => {
    const { harness, setTransient } = await bootTransientRetryHarness();

    const retryStart = harness.taskHandles.length;
    setTransient(true);
    harness.setConnected(false);
    harness.setConnected(true);
    await flushMicrotasks();

    const retries = harness.taskHandles.slice(retryStart) as any[];
    expect(retries).toHaveLength(2);
    expect(retries.map((handle) => handle.seconds)).toEqual([1.5, 1.5]);
    expect(harness.toasts).toEqual([]);

    const page = harness.settingsPages[0];
    findByKey(page.render(harness.view), "agy-gui-quota-pill-select");
    expect(collectNodes(page.render(harness.view)).filter((node) => node.type === "settingsRow" && node.props.key === "agy-notice-error")).toEqual([]);

    const pillComp = harness.composerPills[0];
    let pill = pillComp.show({ sessionId: "s2" });
    expect(pill.label).toBe("AGY 82%");
    expect(collectNodes(pillComp.renderMenu(harness.view, { sessionId: "s2" })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);

    setTransient(false);
    const settingsBefore = harness.rpcCalls.filter((call) => call.method === "getSettings").length;
    const quotaBefore = harness.rpcCalls.filter((call) => call.method === "quota").length;
    for (const handle of retries) handle.run();
    await flushMicrotasks();

    expect(harness.rpcCalls.filter((call) => call.method === "getSettings")).toHaveLength(settingsBefore + 1);
    expect(harness.rpcCalls.filter((call) => call.method === "quota")).toHaveLength(quotaBefore + 1);
    expect(harness.toasts).toEqual([]);
    pill = pillComp.show({ sessionId: "s2" });
    expect(pill.label).toBe("AGY 82%");
    expect(collectNodes(pillComp.renderMenu(harness.view, { sessionId: "s2" })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);
  });

  test("exhausted transient retries surface settings and pill errors without background toasts", async () => {
    const { harness, setTransient } = await bootTransientRetryHarness();

    const settingsBefore = harness.rpcCalls.filter((call) => call.method === "getSettings").length;
    const quotaBefore = harness.rpcCalls.filter((call) => call.method === "quota").length;
    let retryCursor = harness.taskHandles.length;
    setTransient(true);
    harness.setConnected(false);
    harness.setConnected(true);
    await flushMicrotasks();

    for (let round = 0; round < 2; round += 1) {
      const pending = (harness.taskHandles as any[]).slice(retryCursor);
      retryCursor = harness.taskHandles.length;
      expect(pending).toHaveLength(2);
      for (const handle of pending) handle.run();
      await flushMicrotasks();
    }
    expect((harness.taskHandles as any[]).slice(retryCursor)).toHaveLength(0);
    expect(harness.rpcCalls.filter((call) => call.method === "getSettings")).toHaveLength(settingsBefore + 3);
    expect(harness.rpcCalls.filter((call) => call.method === "quota")).toHaveLength(quotaBefore + 3);
    expect(harness.toasts).toEqual([]);

    const errorRow = findByKey(harness.settingsPages[0].render(harness.view), "agy-notice-error");
    expect(errorRow.props.description).toBe("RPC is unavailable: agy-client");
    const alertRow = findByKey(harness.composerPills[0].renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-row-alert");
    expect(collectNodes(alertRow).filter((n) => n.type === "text").map((n) => n.props.text)).toContain("RPC is unavailable: agy-client");
    expect(collectNodes(alertRow).find((n) => n.type === "icon")?.props.tone).toBe("danger");
  });

  test("disposing while RPC retries are pending cancels them and prevents further calls", async () => {
    const { harness, setTransient } = await bootTransientRetryHarness();

    const retryStart = harness.taskHandles.length;
    setTransient(true);
    harness.setConnected(false);
    harness.setConnected(true);
    await flushMicrotasks();
    const retries = harness.taskHandles.slice(retryStart) as any[];
    expect(retries).toHaveLength(2);

    harness.dispose();
    expect(retries.every((handle) => handle.cancelled === true)).toBe(true);

    const callsBefore = harness.rpcCalls.length;
    for (const handle of retries) handle.run();
    await flushMicrotasks();
    expect(harness.rpcCalls.length).toBe(callsBefore);
    expect(harness.toasts).toEqual([]);
  });

  test("an active block skips reconnect quota fetches and transient retries", async () => {
    const harness = createHarness();
    routeSession(harness, "s2");
    await boot(harness);

    const count = (method: string) => harness.rpcCalls.filter((call) => call.method === method).length;
    const activeHandles = () => harness.taskHandles.filter((handle) => !handle.cancelled && !handle.fired).length;
    const settingsBefore = count("getSettings");
    const quotaBefore = count("quota");
    const handlesBefore = activeHandles();

    emitState(harness, "tos_disabled");
    harness.setConnected(false);
    harness.setConnected(true);
    await flushMicrotasks();

    expect(count("getSettings")).toBe(settingsBefore + 1);
    expect(count("quota")).toBe(quotaBefore);
    expect(activeHandles()).toBe(handlesBefore);
    const toastsAfterTos = harness.toasts.length;

    emitState(harness, "cooldown");
    harness.emitRoutedChanged();
    await flushMicrotasks();

    expect(count("quota")).toBe(quotaBefore);
    expect(activeHandles()).toBe(handlesBefore);
    expect(harness.toasts).toHaveLength(toastsAfterTos);

    const inflight = createHarness();
    const deferred: { reject?: (err: any) => void } = {};
    inflight.rpcHandlers.set(
      "quota",
      () =>
        new Promise((_resolve, reject) => {
          deferred.reject = reject;
        }),
    );
    routeSession(inflight, "s3");
    await boot(inflight);
    expect(deferred.reject).toBeDefined();

    inflight.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    await flushMicrotasks();
    const inflightHandles = inflight.taskHandles.length;
    deferred.reject?.({ type: "rpc.plugin", message: "RPC is unavailable: agy-client" });
    await flushMicrotasks();
    expect(inflight.taskHandles).toHaveLength(inflightHandles);
  });

  test("the background update notice offers a clickable install action with a persistent loading toast", async () => {
    const harness = await bootQuotaHarness({ ...pluginOptions(), routeSession: false });

    const autoCheck = harness.taskHandles.find((handle: any) => typeof handle.run === "function") as any;
    autoCheck.run();
    await flushMicrotasks();

    expect(harness.toastShows).toHaveLength(1);
    const notice = harness.toastShows[0].spec;
    expect(notice).toMatchObject({ title: "Antigravity Update Available", description: "Antigravity plugin update available (9.9.9).", variant: "default", duration: 10 });
    expect(notice.actions).toHaveLength(1);
    expect(notice.actions[0]).toMatchObject({ label: "Install update", variant: "primary" });

    notice.actions[0].run();
    expect(harness.toastShows).toHaveLength(2);
    expect(harness.toastShows[1].spec).toEqual({ title: "Updating Antigravity plugin", description: "Downloading and installing update...", variant: "loading", persistent: true });
    await flushMicrotasks();

    expect(harness.requestCalls.map((call) => call.path)).toEqual(["/api/plugin", "/api/plugin/check", "/api/plugin/update"]);
    expect(harness.requestCalls[2].body).toEqual({ targets: ["opencode-agy-client"] });
    expect(harness.requestCalls[2].options).toEqual({ timeout: 120 });
    expect(harness.toastShows[1].dismissed).toBe(true);
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity Updated", "Antigravity plugin updated. Restart OpenCode Rune to load UI changes."] });

    harness.sessions.byId.set("s2", { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro" });
    const updateRow = findByKey(harness.composerPills[0].renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-update");
    expect(collectNodes(updateRow).filter((n) => n.type === "text").map((n) => n.props.text)).toContain("Check for updates");
  });

  test("a failed manual install reports an error and dismisses the loading toast", async () => {
    const harness = await bootQuotaHarness({ updateResult: false, ...pluginOptions(), routeSession: false });

    harness.commands.find((command) => command.id === "update.check").run();
    await flushMicrotasks();

    expect(harness.confirmCalls).toHaveLength(1);
    expect(harness.toastShows).toHaveLength(1);
    expect(harness.toastShows[0].spec).toMatchObject({ title: "Updating Antigravity plugin", variant: "loading", persistent: true });
    expect(harness.toastShows[0].dismissed).toBe(true);
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity Updates", "Plugin update failed. Check your connection and plugin list, then try again."] });
  });

  test("plugin update checks pass the routed session directory", async () => {
    const harness = await bootQuotaHarness({ ...pluginOptions("1.0.0", false), routeSession: "s4" });

    harness.commands.find((command) => command.id === "update.check").run();
    await flushMicrotasks();

    expect(harness.requestCalls.map((call) => call.path)).toEqual(["/api/plugin", "/api/plugin/check"]);
    expect(harness.requestCalls.map((call) => call.options)).toEqual([{ directory: "C:\\ws", timeout: 30 }, { directory: "C:\\ws", timeout: 30 }]);
  });

  test("the automatic update check defers during cold boot until the server connects", async () => {
    const harness = await bootQuotaHarness({ isLive: false, ...pluginOptions(), routeSession: false });

    const autoCheck = harness.taskHandles.find((handle: any) => typeof handle.run === "function" && handle.seconds === 1.5) as any;
    expect(autoCheck.seconds).toBe(1.5);
    autoCheck.run();
    await flushMicrotasks();

    expect(harness.requestCalls).toHaveLength(0);
    expect(harness.toasts).toHaveLength(0);

    harness.setServerLive(true);
    harness.setConnected(true);
    await flushMicrotasks();

    expect(harness.requestCalls.map((call) => call.path)).toEqual(["/api/plugin", "/api/plugin/check"]);
    expect(harness.storeValue("update-prefs").lastCheckedAt).toBe(NOW);
    expect(harness.toastShows).toHaveLength(1);
    expect(harness.toastShows[0].spec).toMatchObject({ title: "Antigravity Update Available", description: "Antigravity plugin update available (9.9.9).", variant: "default", duration: 10 });
  });

  test("background auto-check failures stay silent while manual checks show an error toast", async () => {
    const errorMessage =
      "GET /api/plugin: connection failed: No connection could be made because the target machine actively refused it. (os error 10061)";
    const harness = await bootQuotaHarness({ isLive: true, pluginListResult: { ok: false, error: errorMessage }, routeSession: false });

    const autoCheck = harness.taskHandles.find((handle: any) => typeof handle.run === "function" && handle.seconds === 1.5) as any;
    autoCheck.run();
    await flushMicrotasks();

    expect(harness.requestCalls).toHaveLength(1);
    expect(harness.requestCalls[0].path).toBe("/api/plugin");
    expect(harness.toasts).toHaveLength(0);

    harness.commands.find((command) => command.id === "update.check").run();
    await flushMicrotasks();

    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity Updates", errorMessage] });
  });

  test("Reset all confirms through the dialog and calls resetSettings", async () => {
    const harness = await bootWithSettings({ overrides: { gui: { quotaPill: "off" } } });
    harness.rpcHandlers.set("resetSettings", async () => rpcOutput(settingsPayload()));
    const page = harness.settingsPages[0];

    const actionButtons = collectNodes(page.renderActions(harness.view)).filter((node) => node.type === "button");
    expect(actionButtons.map((node) => node.props.key)).toEqual(["agy-settings-reset-button", "agy-settings-refresh"]);

    // Header Reset is disabled with no overrides and absent from the page body.
    const noOverride = await bootWithSettings();
    expect(findByKey(noOverride.settingsPages[0].renderActions(noOverride.view), "agy-settings-reset-button").props.disabled).toBe(true);
    const bodyNodes = collectNodes(page.render(harness.view));
    expect(bodyNodes.some((node) => node.props?.key === "agy-section-reset" || node.props?.id === "agy-section-reset")).toBe(false);
    expect(bodyNodes.filter((node) => node.type === "settingsList").map((node) => node.props.title)).toEqual(SECTION_TITLES);
    expect(bodyNodes.some((node) => node.props?.key === "agy-settings-reset-button")).toBe(false);

    const resetAll = findByKey(page.renderActions(harness.view), "agy-settings-reset-button");
    expect(resetAll.props.disabled).toBe(false);
    resetAll.props.onPress();
    await flushMicrotasks();

    expect(harness.confirmCalls).toHaveLength(1);
    expect(harness.confirmCalls[0]).toEqual({ title: "Reset Antigravity settings", body: "Clear 1 saved setting and restore defaults?", confirmLabel: "Reset all settings", destructive: true });
    expect(lastInput(harness, "resetSettings")).toEqual({});
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity", "Settings reset to defaults."] });

    const declined = await bootQuotaHarness({ confirmResult: false, settings: { overrides: { gui: { quotaPill: "off" } } }, routeSession: false });
    findByKey(declined.settingsPages[0].renderActions(declined.view), "agy-settings-reset-button").props.onPress();
    await flushMicrotasks();
    expect(declined.confirmCalls).toHaveLength(1);
    expect(declined.rpcCalls.some((call) => call.method === "resetSettings")).toBe(false);
  });

  test("applies settings_changed events to the live settings page", async () => {
    const harness = await bootWithSettings();
    const page = harness.settingsPages[0];
    expect(findByKey(page.render(harness.view), "agy-gui-quota-pill-select").props.value).toBe("auto");

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }));

    expect(findByKey(page.render(harness.view), "agy-gui-quota-pill-select").props.value).toBe("off");
    expect(harness.signalFires()).toBeGreaterThan(1);
  });

  test("ComposerPill hides for other providers and when gui.quotaPill is \"off\"", async () => {
    const harness = await bootWithSettings();
    expect(harness.composerPills).toHaveLength(1);
    expect(harness.composerPills[0].id).toBe("quota");

    harness.sessions.byId.set("s1", { id: "s1", providerId: "opencode", modelId: "gpt-5" });
    expect(harness.composerPills[0].show({ sessionId: "s1" })).toBeNull();

    harness.sessions.byId.set("s2", { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro" });
    expect(harness.composerPills[0].show({ sessionId: "s2" })).not.toBeNull();

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }));
    expect(harness.composerPills[0].show({ sessionId: "s2" })).toBeNull();
  });

  test("ComposerPill renders quota rows, alerts, and pauses fetches during a block", async () => {
    const harness = await bootQuotaHarness({ quota: { entries: [quotaEntry()], text: "raw quota text" } });

    const pillComp = harness.composerPills[0];
    let pillView = pillComp.show({ sessionId: "s2" });
    expect(pillView.label).toBe("AGY 82%");
    expect(pillView.tone).toBeUndefined();
    expect("rows" in pillView).toBe(false);
    const initialMenu = pillComp.renderMenu(harness.view, { sessionId: "s2" });
    expect(
      collectNodes(initialMenu)
        .filter((n) => typeof n.props?.key === "string" && (n.props.key.startsWith("agy-pill-row-bucket-") || n.props.key.startsWith("agy-pill-action-")))
        .map((n) => n.props.key),
    ).toEqual(["agy-pill-row-bucket-0", "agy-pill-action-status", "agy-pill-action-status-verbose", "agy-pill-action-quota", "agy-pill-action-refresh", "agy-pill-action-update"]);

    emitState(harness, "cooldown");
    pillView = pillComp.show({ sessionId: "s2" });
    expect(pillView.label).toBe("AGY paused · 45s");
    expect(pillView.tone).toBe("warning");
    const cooldownAlert = findByKey(pillComp.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-row-alert");
    expect(collectNodes(cooldownAlert).filter((n) => n.type === "text").map((n) => n.props.text)).toContain("Antigravity cooldown active.");
    expect(collectNodes(cooldownAlert).find((n) => n.type === "badge")?.props.text).toBe("paused · 45s");

    const quotaCallsBefore = harness.rpcCalls.filter((call) => call.method === "quota").length;
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(harness.rpcCalls.filter((call) => call.method === "quota").length).toBe(quotaCallsBefore);

    emitState(harness, "tos_disabled");
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(harness.rpcCalls.filter((call) => call.method === "quota").length).toBe(quotaCallsBefore);
    pillView = pillComp.show({ sessionId: "s2" });
    expect(pillView.label).toBe("AGY disabled");
    expect(pillView.tone).toBe("danger");
    const tosAlert = findByKey(pillComp.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-row-alert");
    expect(collectNodes(tosAlert).find((n) => n.type === "badge")?.props.text).toBe("ToS");
  });


  test("ComposerPill renderMenu renders quota and alert rows with clickable action rows", async () => {
    const harness = await bootQuotaHarness({ quota: { entries: [quotaEntry()], text: "raw quota text" } });

    const pill = harness.composerPills[0];
    expect(typeof pill.renderMenu).toBe("function");
    harness.sessions.byId.set("s1", { id: "s1", providerId: "opencode", modelId: "gpt-5" });
    expect(pill.renderMenu(harness.view, { sessionId: "s1" })).toBeNull();
    const menu = pill.renderMenu(harness.view, { sessionId: "s2" });
    expect(collectNodes(menu).filter((node) => node.type === "divider")).toHaveLength(1);

    const bucketRow = findByKey(menu, "agy-pill-row-bucket-0");
    expect(bucketRow.type).toBe("row");
    expect(bucketRow.props.help).toBe("Gemini 2.5 Pro: 82% left (good).");
    expect(bucketRow.children.map((node: any) => node.type)).toEqual(["progressCircle", "col"]);
    const circle = bucketRow.children[0];
    expect(circle.props).toEqual({ percentage: 82, size: 16, track: "border-weak", progress: "markdown-quote" });
    const bucketCol = bucketRow.children[1];
    expect(bucketCol.props).toMatchObject({ key: "agy-pill-row-text-bucket-0", grow: 1, gap: 1 });
    expect(bucketCol.children.map((node: any) => node.type)).toEqual(["row", "text"]);
    const bucketTop = findByKey(menu, "agy-pill-row-top-bucket-0");
    const bucketTexts = collectNodes(bucketTop).filter((node) => node.type === "text");
    expect(bucketTexts.map((node) => node.props.text)).toEqual(["Gemini 2.5 Pro", "82%"]);
    expect(bucketTexts[0].props).toMatchObject({ size: 12, color: "text-strong", truncate: true, grow: 1 });
    expect(bucketTexts[1].props).toMatchObject({ size: 12, tabular: true, color: "text-strong" });
    expect(collectNodes(bucketCol).some((node) => node.props?.key === "agy-pill-row-sub-bucket-0")).toBe(false);
    const paceLine = bucketCol.children[1];
    expect(paceLine.props).toMatchObject({ text: "good", size: 10, truncate: true, color: "text-weaker" });
    expect(collectNodes(bucketRow).some((node) => node.type === "icon")).toBe(false);
    expect(collectNodes(menu).some((node) => node.props?.key === "agy-pill-updated")).toBe(false);

    const menuTexts = collectNodes(menu)
      .filter((node) => node.type === "text")
      .map((node) => node.props.text);
    expect(menuTexts).toEqual(["Gemini 2.5 Pro", "82%", "good", "Show status", "Show verbose status", "Refresh quota", "Updated 22:13", "Refresh session", "Check for updates"]);

    const statusAction = findByKey(menu, "agy-pill-action-status");
    expect(typeof statusAction.props.onPress).toBe("function");
    const quotaAction = findByKey(menu, "agy-pill-action-quota");
    expect(typeof quotaAction.props.onPress).toBe("function");
    const quotaIcon = collectNodes(quotaAction).find((node) => node.type === "icon");
    expect(quotaIcon?.props).toEqual({ size: 13, name: "refresh" });
    const quotaActionTexts = collectNodes(quotaAction).filter((node) => node.type === "text");
    expect(quotaActionTexts.map((node) => node.props.text)).toEqual(["Refresh quota", "Updated 22:13"]);
    expect(quotaActionTexts[1].props).toMatchObject({ size: 11, tabular: true, color: "text-weaker" });

    emitState(harness, "cooldown");
    const alertRow = findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-row-alert");
    expect(alertRow.type).toBe("row");
    const alertTexts = collectNodes(alertRow).filter((node) => node.type === "text");
    expect(alertTexts.map((node) => node.props.text)).toEqual(["Antigravity cooldown active."]);
    const badge = collectNodes(alertRow).find((node) => node.type === "badge");
    expect(badge?.props).toEqual({ text: "paused · 45s" });
    expect(collectNodes(alertRow).some((node) => node.type === "progressCircle")).toBe(false);
  });

  test("ComposerPill maps pace-aware Weekly bucket levels to the 3-tier non-status palette", async () => {
    const day = 24 * 60 * 60 * 1000;
    const weeklyEntries = [
      quotaEntry("gemini-weekly-a", "Weekly A", 50, { resetTimeIso: new Date(NOW + 5 * day).toISOString() }),
      quotaEntry("gemini-weekly-b", "Weekly B", 40, { resetTimeIso: new Date(NOW + 6 * day).toISOString() }),
    ];
    const harness = await bootQuotaHarness({ quota: { entries: weeklyEntries, text: "" } });

    const pill = harness.composerPills[0];
    const pillView = pill.show({ sessionId: "s2" });
    expect(pillView.tone).toBe("accent");
    expect("rows" in pillView).toBe(false);

    const menu = pill.renderMenu(harness.view, { sessionId: "s2" });
    const rowA = findByKey(menu, "agy-pill-row-bucket-0");
    const rowB = findByKey(menu, "agy-pill-row-bucket-1");
    expect(rowA.type).toBe("row");
    expect(rowB.type).toBe("row");
    expect(rowA.props).toMatchObject({ align: "center", gap: 10, px: 8, py: 5 });
    expect(rowB.props).toMatchObject({ align: "center", gap: 10, px: 8, py: 5 });
    expect(rowA.props.help).toBe("Weekly A: 50% left, resets in 5d 0h (fast pace, ~2d 0h left).");
    expect(rowB.props.help).toBe("Weekly B: 40% left, resets in 6d 0h (very fast pace, ~16h 0m left).");
    expect(rowA.props.tooltip).toBeUndefined();
    expect(rowB.props.tooltip).toBeUndefined();
    expect(rowA.children.map((node: any) => node.type)).toEqual(["progressCircle", "col"]);
    expect(rowB.children.map((node: any) => node.type)).toEqual(["progressCircle", "col"]);
    const circleA = rowA.children[0];
    const circleB = rowB.children[0];
    expect(circleA.props).toEqual({ percentage: 50, size: 16, track: "border-weak", progress: "markdown-code" });
    expect(circleB.props).toEqual({ percentage: 40, size: 16, track: "border-weak", progress: "markdown-heading" });
    const topA = findByKey(menu, "agy-pill-row-top-bucket-0");
    const topB = findByKey(menu, "agy-pill-row-top-bucket-1");
    expect(collectNodes(topA).filter((node) => node.type === "text")[1]?.props.color).toBe("markdown-code");
    expect(collectNodes(topB).filter((node) => node.type === "text")[1]?.props.color).toBe("markdown-heading");
    const subA = findByKey(menu, "agy-pill-row-sub-bucket-0");
    const subB = findByKey(menu, "agy-pill-row-sub-bucket-1");
    const subATexts = collectNodes(subA).filter((node) => node.type === "text");
    const subBTexts = collectNodes(subB).filter((node) => node.type === "text");
    expect(subATexts.map((node) => node.props.text)).toEqual(["5d", "19 Nov 22:13"]);
    expect(subBTexts.map((node) => node.props.text)).toEqual(["6d", "20 Nov 22:13"]);
    expect(subATexts[0].props).toMatchObject({ size: 10, color: "text-weak", tabular: true });
    expect(subATexts[1].props).toMatchObject({ size: 10, color: "text-weak", tabular: true });
    expect(subBTexts[0].props).toMatchObject({ size: 10, color: "text-weak", tabular: true });
    expect(subBTexts[1].props).toMatchObject({ size: 10, color: "text-weak", tabular: true });
    const colA = rowA.children[1];
    const colB = rowB.children[1];
    expect(colA.children.map((node: any) => node.type)).toEqual(["row", "row", "text"]);
    expect(colB.children.map((node: any) => node.type)).toEqual(["row", "row", "text"]);
    const paceA = colA.children[2];
    const paceB = colB.children[2];
    expect(paceA.props).toMatchObject({ text: "fast pace (~2d 0h left)", size: 10, truncate: true, color: "markdown-code" });
    expect(paceB.props).toMatchObject({ text: "very fast pace (~16h 0m left)", size: 10, truncate: true, color: "markdown-heading" });
    expect(paceA.props.pl).toBeUndefined();
    expect(paceB.props.pl).toBeUndefined();
  });

  test("ComposerPill renderMenu keeps 100% bucket rows single-line with no pace subline", async () => {
    const harness = await bootQuotaHarness({ quota: { entries: [quotaEntry(undefined, undefined, 100, { resetTimeIso: new Date(NOW + 2 * 60 * 60 * 1000).toISOString() })], text: "" } });

    const pill = harness.composerPills[0];
    expect("rows" in pill.show({ sessionId: "s2" })).toBe(false);

    const menu = pill.renderMenu(harness.view, { sessionId: "s2" });
    const bucketRow = findByKey(menu, "agy-pill-row-bucket-0");
    expect(bucketRow.type).toBe("row");
    expect(bucketRow.children.map((node: any) => node.type)).toEqual(["progressCircle", "col"]);
    expect(bucketRow.children[0].props).toEqual({ percentage: 100, size: 16, track: "border-weak", progress: "markdown-quote" });
    const bucketCol = bucketRow.children[1];
    expect(bucketCol.props).toMatchObject({ key: "agy-pill-row-text-bucket-0", grow: 1, gap: 1 });
    expect(bucketCol.children.map((node: any) => node.type)).toEqual(["row"]);
    const bucketTop = bucketCol.children[0];
    const topTexts = collectNodes(bucketTop).filter((node) => node.type === "text");
    expect(topTexts.map((node) => node.props.text)).toEqual(["Gemini 2.5 Pro", "100%"]);
    expect(topTexts[0].props).toMatchObject({ size: 12, color: "text-strong", truncate: true, grow: 1 });
    expect(topTexts[1].props).toMatchObject({ size: 12, tabular: true, color: "text-strong" });
    expect(collectNodes(menu).some((node) => node.props?.key === "agy-pill-row-sub-bucket-0")).toBe(false);
    expect(collectNodes(bucketRow).some((node) => node.type === "text" && node.props.pl === 22)).toBe(false);
  });

  test("ComposerPill renderMenu action rows close the popover unless keepOpen and run their action", async () => {
    const harness = createHarness();
    harness.rpcHandlers.set("status", async () => rpcOutput({ summary: "Bridge ready", markdown: "# Antigravity" }));
    let quotaCalls = 0;
    let resolveQuota: ((value: any) => void) | undefined;
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      if (quotaCalls === 1) return Promise.resolve(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "raw quota text" }));
      return new Promise((resolve) => { resolveQuota = resolve; });
    });
    routeSession(harness, "s2");
    await boot(harness);

    const pill = harness.composerPills[0];

    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-status").props.onPress();
    await flushMicrotasks();
    expect(harness.popoverCloses).toEqual(["closed"]);
    expect(lastInput(harness, "status")).toEqual({ sessionID: "s2" });
    expect(harness.dialogOpens.at(-1)?.id).toBe("status");

    const idleQuotaAction = findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota");
    const idleQuotaTexts = collectNodes(idleQuotaAction).filter((node) => node.type === "text");
    expect(idleQuotaTexts.map((node) => node.props.text)).toEqual(["Refresh quota", "Updated 22:13"]);
    expect(idleQuotaTexts[1].props).toMatchObject({ size: 11, tabular: true, color: "text-weaker" });

    const quotaCallsBefore = harness.rpcCalls.filter((call) => call.method === "quota").length;
    const dialogOpensBefore = harness.dialogOpens.length;
    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    expect(resolveQuota).toBeDefined();
    expect(harness.popoverCloses).toEqual(["closed"]);
    expect(harness.rpcCalls.filter((call) => call.method === "quota").length).toBe(quotaCallsBefore + 1);
    expect(harness.dialogOpens.length).toBe(dialogOpensBefore);
    expect(harness.dialogOpens.some((dialog) => dialog.id === "quota")).toBe(false);

    const loadingQuotaAction = findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota");
    const loadingQuotaTexts = collectNodes(loadingQuotaAction).filter((node) => node.type === "text");
    expect(loadingQuotaTexts.map((node) => node.props.text)).toEqual(["Refresh quota", "Refreshing…"]);
    expect(loadingQuotaTexts[1].props).toMatchObject({ size: 11, tabular: true, color: "text-weak" });

    resolveQuota?.(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "raw quota text" }));
    await flushMicrotasks();
    expect(harness.popoverCloses).toEqual(["closed"]);
    expect(harness.dialogOpens.length).toBe(dialogOpensBefore);
    const settledQuotaAction = findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota");
    const settledQuotaTexts = collectNodes(settledQuotaAction).filter((node) => node.type === "text");
    expect(settledQuotaTexts.map((node) => node.props.text)).toEqual(["Refresh quota", "Updated"]);
    expect(settledQuotaTexts[1].props).toMatchObject({ size: 11, tabular: true, color: "status-success" });

    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-refresh").props.onPress();
    await flushMicrotasks();
    expect(harness.popoverCloses).toEqual(["closed", "closed"]);
    expect(lastInput(harness, "reset")).toEqual({ sessionID: "s2" });
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity session refreshed", "OpenCode keeps your chat history. Your next message starts a new Antigravity session."] });

  });

  test("commands respect gui.commands and open status and quota dialogs", async () => {
    const harness = createHarness();
    harness.rpcHandlers.set("status", async () => rpcOutput({ summary: "Bridge ready", markdown: "# Antigravity\nAll good" }));
    harness.rpcHandlers.set("quota", async () => rpcOutput({ entries: [{ name: "gemini", label: "Gemini", percentRemaining: 40, resetTimeIso: new Date(NOW + 2 * 60 * 60 * 1000).toISOString() }], text: "raw quota text" }));
    routeSession(harness, "s3");
    harness.rpcHandlers.set("updateSettings", async (input: any) => rpcOutput(settingsPayload({ effective: { updates: { autoCheck: input.updates.autoCheck } }, overrides: { updates: { autoCheck: input.updates.autoCheck } } })));
    await boot(harness);

    expect(harness.commands.map((command) => command.id)).toEqual([
      "settings",
      "status",
      "status.verbose",
      "quota",
      "refresh",
      "update.check",
      "update.auto",
    ]);
    expect(harness.commands.every((command) => command.enabled() === true)).toBe(true);
    expect(harness.commands.every((command) => command.hidden() === false)).toBe(true);
    for (const command of harness.commands) {
      if (command.id === "refresh") expect(command.requiresSession).toBe(true);
      else expect(command.requiresSession).toBeUndefined();
      expect(command).not.toHaveProperty("slash");
    }

    harness.commands.find((command) => command.id === "status").run();
    await flushMicrotasks();
    expect(harness.dialogOpens.at(-1)).toEqual({ id: "status", data: { title: "Antigravity Status", markdown: "# Antigravity\nAll good" } });
    expect(lastInput(harness, "status")).toEqual({ sessionID: "s3" });
    expect(harness.rpcCalls.filter((call) => call.method === "status").at(-1)?.options).toEqual({ directory: "C:\\ws", timeout: 30 });

    harness.commands.find((command) => command.id === "status.verbose").run();
    await flushMicrotasks();
    expect(harness.dialogOpens.at(-1)?.id).toBe("status.verbose");
    expect(harness.dialogOpens.at(-1)?.data.title).toBe("Antigravity Status (Verbose)");
    expect(lastInput(harness, "status")).toEqual({ sessionID: "s3", verbose: true });

    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    const quotaDialog = harness.dialogOpens.at(-1);
    expect(quotaDialog.id).toBe("quota");
    expect(Object.keys(quotaDialog.data)).toEqual(["text"]);
    expect(quotaDialog.data.text).toContain("Gemini");
    expect(quotaDialog.data.text).toContain("40%");
    expect(quotaDialog.data.text).toContain("resets in 2h 0m");

    harness.commands.find((command) => command.id === "update.auto").run();
    await flushMicrotasks();
    expect(harness.storeValue("update-prefs")).toEqual({ autoCheck: false, lastCheckedAt: 0 });
    expect(lastInput(harness, "updateSettings")).toEqual({ updates: { autoCheck: false } });
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity", "Automatic update checks are off."] });

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { commands: false } } }));
    expect(harness.commands.every((command) => command.enabled() === false)).toBe(true);
    expect(harness.commands.every((command) => command.hidden() === true)).toBe(true);
  });

  test("settings action memo key ignores quota bridge editor edits and tracks changed", async () => {
    const harness = await bootWithSettings();
    const page = harness.settingsPages[0];
    page.renderActions(harness.view);
    findByKey(page.render(harness.view), "agy-quota-bridge-port-field").props.editor.SetText("8081");
    findByKey(page.render(harness.view), "agy-quota-bridge-token-field").props.editor.SetText("edited-token");
    page.renderActions(harness.view);
    const versions = harness.memoCalls.filter((call) => call.key === "agy-settings-actions").map((call) => call.version);
    expect(versions).toHaveLength(2);
    expect(versions[1]).toBe(versions[0]);

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }));
    page.renderActions(harness.view);
    const updated = harness.memoCalls.filter((call) => call.key === "agy-settings-actions").map((call) => call.version);
    expect(updated).toHaveLength(3);
    expect(updated[2]).not.toBe(updated[1]);
  });

  test("status and quota dialogs copy through System.CopyText", async () => {
    const harness = await bootWithSettings();
    expect(harness.dialogs.map((dialog) => dialog.id)).toEqual(["status", "status.verbose", "quota"]);

    const statusDialog = harness.dialogs[0];
    expect(statusDialog.title).toBe("Antigravity Status");
    expect(statusDialog.size).toBe("large");
    const statusTree = statusDialog.render(harness.view, { data: { markdown: "# Status", title: "Antigravity Status" } });
    findByKey(statusTree, "agy-status-dialog-copy").props.onPress();
    expect(harness.copied).toEqual(["# Status"]);
    expect(harness.toasts.at(-1)).toEqual({ level: "info", args: ["Copied Antigravity status"] });
    findByKey(statusTree, "agy-status-dialog-close").props.onPress();
    const markdownNode = collectNodes(statusTree).find((node) => node.type === "markdown");
    expect(markdownNode?.props.source).toBe("# Status");

    const verboseDialog = harness.dialogs[1];
    expect(verboseDialog.title).toBe("Antigravity Status (Verbose)");
    expect(verboseDialog.size).toBe("x-large");
    const verboseTree = verboseDialog.render(harness.view, { data: { markdown: "# Verbose" } });
    expect(collectNodes(verboseTree).find((node) => node.type === "markdown")?.props.source).toBe("# Verbose");
    findByKey(verboseTree, "agy-status-dialog-copy").props.onPress();
    expect(harness.copied.at(-1)).toBe("# Verbose");
    expect(harness.toasts.at(-1)).toEqual({ level: "info", args: ["Copied Antigravity status"] });

    const quotaDialog = harness.dialogs[2];
    const quotaTree = quotaDialog.render(harness.view, { data: { text: "Gemini  ████░░░░░░   40%" } });
    expect(collectNodes(quotaTree).find((node) => node.type === "dialogHeader")?.props).toMatchObject({ title: "Antigravity Quota", description: "Remaining Antigravity model quota" });
    const codeNode = collectNodes(quotaTree).find((node) => node.type === "code");
    expect(codeNode?.props.content).toBe("Gemini  ████░░░░░░   40%");
    findByKey(quotaTree, "agy-quota-dialog-copy").props.onPress();
    expect(harness.copied.at(-1)).toBe("Gemini  ████░░░░░░   40%");
    expect(harness.toasts.at(-1)).toEqual({ level: "info", args: ["Copied Antigravity quota"] });
  });

  test("Store.Memory preserves quota state across a simulated Rune reload", async () => {
    const entries = [quotaEntry(undefined, undefined, 64)];
    const harness = await bootQuotaHarness({ quota: { entries, text: "" }, routeSession: "s9" });

    emitState(harness, "cooldown");
    expect(harness.storeMemory("agy-quota-state-v1")).toEqual({ quotaSessionId: "s9", quotaServerKey: "", quotaEntries: entries, quotaUpdatedAt: NOW, block: { kind: "cooldown", untilMs: NOW + 45000, message: "Antigravity cooldown active." }, alert: "Antigravity cooldown active." });

    harness.dispose();
    await boot(harness);

    const pillComp = harness.composerPills.at(-1);
    const pill = pillComp.show({ sessionId: "s9" });
    expect(pill).not.toBeNull();
    expect(pill.label).toBe("AGY paused · 45s");
    const restoredMenu = pillComp.renderMenu(harness.view, { sessionId: "s9" });
    const restoredAlert = findByKey(restoredMenu, "agy-pill-row-alert");
    expect(collectNodes(restoredAlert).filter((n) => n.type === "text").map((n) => n.props.text)).toContain("Antigravity cooldown active.");
    expect(collectNodes(restoredAlert).find((n) => n.type === "badge")?.props.text).toBe("paused · 45s");
    expect(collectNodes(restoredMenu).some((n) => n.props?.key === "agy-pill-row-bucket-0")).toBe(true);

    emitState(harness, "cooldown");
    expect(harness.storeMemory("agy-quota-state-v1").quotaUpdatedAt).toBe(NOW);
  });

  test("switching servers clears prior quota/block/alert state and drops in-flight RPC responses from the old server", async () => {
    const harness = createHarness({ serverKey: "server-a" });
    const pendingQuota: Array<(value: any) => void> = [];
    let quotaCalls = 0;
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      if (quotaCalls === 1) return rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" });
      return new Promise<any>((resolve) => { pendingQuota.push(resolve); });
    });
    routeSession(harness, "s2");
    await boot(harness);

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaSessionId: "s2",
      quotaServerKey: "server-a",
      quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
      block: { kind: "none" },
      alert: "",
    });

    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    expect(pendingQuota).toHaveLength(1);

    emitState(harness, "cooldown");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");

    const getSettingsCallsBefore = harness.rpcCalls.filter((call) => call.method === "getSettings").length;
    harness.switchServer("server-b");
    await flushMicrotasks();

    expect(harness.rpcCalls.filter((call) => call.method === "getSettings").length).toBeGreaterThan(getSettingsCallsBefore);
    expect(pendingQuota).toHaveLength(2);
    assertServerChangeClearsState(harness, pill, "server-b");

    pendingQuota[0](rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 11 }], text: "" }));
    await flushMicrotasks();

    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY …");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "server-b",
      quotaEntries: [],
      block: { kind: "none" },
      alert: "",
    });

    pendingQuota[1](rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 33 }], text: "" }));
    await flushMicrotasks();

    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 33%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({ quotaSessionId: "s2", quotaServerKey: "server-b", quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 33 }], block: { kind: "none" }, alert: "" });

    harness.dispose();
    expect(harness.disconnected).toContain("servers-changed");
  });

  test("Sessions.RoutedChanged clears prior server state when Servers.Current changed without Servers.Changed", async () => {
    const harness = createHarness({ serverKey: "server-a" });
    const pendingQuota: Array<(value: any) => void> = [];
    let quotaCalls = 0;
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      if (quotaCalls === 1) return rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" });
      return new Promise<any>((resolve) => { pendingQuota.push(resolve); });
    });
    routeSession(harness, "s2");
    await boot(harness);

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");

    emitState(harness, "cooldown");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({ quotaServerKey: "server-a", quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], block: { kind: "cooldown", untilMs: NOW + 45000, message: "Antigravity cooldown active." }, alert: "Antigravity cooldown active." });

    const getSettingsCallsBefore = harness.rpcCalls.filter((call) => call.method === "getSettings").length;
    harness.setServerKeyWithoutChanged("server-b");
    await flushMicrotasks();

    // serverMatches gates block display immediately while state is not cleared until RoutedChanged runs.
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY");
    expect(harness.storeMemory("agy-quota-state-v1").block.kind).toBe("cooldown");
    expect(harness.rpcCalls.filter((call) => call.method === "getSettings").length).toBe(getSettingsCallsBefore);
    expect(pendingQuota).toHaveLength(0);

    harness.emitRoutedChanged();
    await flushMicrotasks();

    expect(harness.rpcCalls.filter((call) => call.method === "getSettings").length).toBeGreaterThan(getSettingsCallsBefore);
    expect(pendingQuota).toHaveLength(1);
    assertServerChangeClearsState(harness, pill, "server-b");

    pendingQuota[0](rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 33 }], text: "" }));
    await flushMicrotasks();

    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 33%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({ quotaSessionId: "s2", quotaServerKey: "server-b", quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 33 }], block: { kind: "none" }, alert: "" });

    harness.dispose();
  });

  test("inactive origin server (Servers.Current returns null) rejects in-flight results and ignores rpc events, badges, and pill", async () => {
    const harness = createHarness({ hostServices: true, serverKey: "srv-a" });
    const pendingSettings: Array<(value: any) => void> = [];
    const pendingQuota: Array<(value: any) => void> = [];
    let settingsCalls = 0;
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", () => {
      settingsCalls += 1;
      if (settingsCalls === 1) return Promise.resolve(rpcOutput(settingsPayload()));
      return new Promise<any>((resolve) => {
        pendingSettings.push(resolve);
      });
    });
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return Promise.resolve(rpcOutput({
          entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
          text: "",
        }));
      }
      return new Promise<any>((resolve) => {
        pendingQuota.push(resolve);
      });
    });
    routeSession(harness, "s2");
    await boot(harness);

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    expect(harness.modelBadgesCalls).toHaveLength(1);

    const page = harness.settingsPages[0];
    findByKey(page.renderActions(harness.view), "agy-settings-refresh").props.onPress();
    await flushMicrotasks();
    expect(pendingSettings).toHaveLength(1);

    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(pendingQuota).toHaveLength(1);

    const memoryBefore = JSON.parse(JSON.stringify(harness.storeMemory("agy-quota-state-v1")));
    const badgesBefore = harness.modelBadgesCalls.length;
    const toastsBefore = harness.toasts.length;

    harness.setServerKeyWithoutChanged(null as any);

    pendingSettings[0](rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "off" } } })));
    pendingQuota[0](rpcOutput({
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 10 }],
      text: "",
    }));
    await flushMicrotasks();

    expect(harness.storeMemory("agy-quota-state-v1")).toEqual(memoryBefore);
    expect(harness.modelBadgesCalls).toHaveLength(badgesBefore);
    expect(harness.toasts).toHaveLength(toastsBefore);
    expect(harness.dialogOpens.filter((dialog) => dialog.id === "quota")).toHaveLength(0);
    expect(pill.show({ sessionId: "s2" })).toBeNull();

    emitState(harness, "cooldown");
    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "claude", label: "Claude", percentRemaining: 10 }],
      updatedAt: NOW + 5000,
    });
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }));
    harness.emitModelsChanged();

    expect(harness.storeMemory("agy-quota-state-v1")).toEqual(memoryBefore);
    expect(harness.modelBadgesCalls).toHaveLength(badgesBefore);
    expect(harness.toasts).toHaveLength(toastsBefore);
    expect(pill.show({ sessionId: "s2" })).toBeNull();

    harness.dispose();
  });

  test("server switch to an inactive origin clears state without loading settings, and switching back reloads cleanly", async () => {
    let settingsCalls = 1;
    let quotaCalls = 0;
    const harness = await bootQuotaHarness({
      hostServices: true,
      serverKey: "srv-a",
      quota: () => {
        quotaCalls += 1;
        return { entries: [quotaEntry()], text: "" };
      },
    });
    harness.rpcHandlers.set("getSettings", async () => {
      settingsCalls += 1;
      return rpcOutput(settingsPayload());
    });

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    expect(settingsCalls).toBe(1);
    expect(quotaCalls).toBe(1);

    emitState(harness, "cooldown");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");

    const badgesBeforeInactive = harness.modelBadgesCalls.length;
    harness.switchServer(null as any);
    await flushMicrotasks();

    expect(settingsCalls).toBe(1);
    expect(quotaCalls).toBe(1);
    expect(pill.show({ sessionId: "s2" })).toBeNull();
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({ quotaServerKey: "", quotaEntries: [], block: { kind: "none" }, alert: "" });
    harness.emitModelsChanged();
    expect(harness.modelBadgesCalls).toHaveLength(badgesBeforeInactive);

    harness.switchServer("srv-a");
    await flushMicrotasks();

    expect(settingsCalls).toBe(2);
    expect(quotaCalls).toBe(2);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({ quotaServerKey: "srv-a", quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], block: { kind: "none" }, alert: "" });

    harness.dispose();
  });

  test("rpc events from another server are ignored while matching serverId events update state", async () => {
    const harness = await bootQuotaHarness({ serverKey: "server-a", quota: { entries: [quotaEntry()], text: "" } });

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");

    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry("claude", "Claude", 10)], updatedAt: NOW + 5000 }, "server-b");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "server-a",
      quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
    });

    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry("claude", "Claude", 10)], updatedAt: NOW + 5000 }, "server-a");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 10%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "server-a",
      quotaEntries: [{ name: "claude", label: "Claude", percentRemaining: 10 }],
    });

    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 45000, message: "Antigravity cooldown active." }, "server-b");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 10%");
    expect(collectNodes(pill.renderMenu(harness.view, { sessionId: "s2" })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);

    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 45000, message: "Antigravity cooldown active." }, "server-a");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");
    expect(collectNodes(pill.renderMenu(harness.view, { sessionId: "s2" })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(true);

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }), "server-b");
    expect(pill.show({ sessionId: "s2" })).not.toBeNull();

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }), "server-a");
    expect(pill.show({ sessionId: "s2" })).toBeNull();

    harness.dispose();
  });

  test("ctx.Disposing cancels task handles and disconnects all subscriptions", async () => {
    const harness = await bootWithSettings();
    expect(harness.taskHandles).toHaveLength(3);
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([300]);

    harness.dispose();

    expect(harness.taskHandles.every((handle) => handle.cancelled)).toBe(true);
    expect(harness.disconnected).toEqual(["rpc.agy-client.", "connected", "routed-changed", "session-changed"]);

    const fires = harness.signalFires();
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }));
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(harness.signalFires()).toBe(fires);
    const hostOnlyHarness = await bootWithSettings();
    hostOnlyHarness.dispose(false);
    expect(hostOnlyHarness.disconnected).toContain("connected");
    expect(hostOnlyHarness.disconnected).toContain("routed-changed");
    expect(hostOnlyHarness.disconnected).toContain("session-changed");

    const throwingHarness = await bootWithSettings();
    const firstHandle = throwingHarness.taskHandles[0];
    const secondHandle = throwingHarness.taskHandles[1];
    let secondCancelled = false;
    firstHandle.cancel = () => { throw new Error("cancel failed"); };
    secondHandle.cancel = () => { secondCancelled = true; };
    expect(() => throwingHarness.dispose()).not.toThrow();
    expect(secondCancelled).toBe(true);
    expect(throwingHarness.disconnected).toEqual(expect.arrayContaining(["routed-changed", "session-changed"]));

  });

  test("ctx.Disposing wakes a sleeping quota poll so the poll task exits", async () => {
    const harness = await bootWithSettings();
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([300]);
    expect(harness.taskSpawnsSettled()).toBe(0);
    harness.dispose();
    expect(pollDelays(harness).every((handle) => handle.cancelled)).toBe(true);
    await flushMicrotasks();
    expect(harness.taskSpawnsSettled()).toBe(1);
  });

  test("commands read settingsChanged.Version() and quota pill reads settingsChanged and quotaChanged versions", async () => {
    const harness = await bootWithSettings();
    harness.sessions.byId.set("s2", { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro" });

    const readsBeforeCommand = harness.versionReads();
    harness.commands[0].enabled();
    expect(harness.versionReads()).toBe(readsBeforeCommand + 1);

    const readsBeforePill = harness.versionReads();
    harness.composerPills[0].show({ sessionId: "s2" });
    expect(harness.versionReads()).toBe(readsBeforePill + 2);
  });

  test("ComposerPill renderMenu memo key tracks the session modelId", async () => {
    const harness = await bootWithSettings();
    harness.sessions.byId.set("s2", { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro" });
    const pill = harness.composerPills[0];
    const menuVersions = () =>
      harness.memoCalls.filter((call) => call.key === "agy-quota-pill-menu-s2").map((call) => call.version);

    pill.renderMenu(harness.view, { sessionId: "s2" });
    pill.renderMenu(harness.view, { sessionId: "s2" });
    expect(menuVersions()).toHaveLength(2);
    expect(menuVersions()[1]).toBe(menuVersions()[0]);
    expect(menuVersions()[0]).toContain("gemini-2.5-pro");

    harness.sessions.byId.set("s2", { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro-next" });
    pill.renderMenu(harness.view, { sessionId: "s2" });
    expect(menuVersions()).toHaveLength(3);
    expect(menuVersions()[2]).not.toBe(menuVersions()[1]);
    expect(menuVersions()[2]).toContain("gemini-2.5-pro-next");
  });

  test("Sessions.Changed fires on routed model changes and refreshes quota when switching onto agy-client", async () => {
    const harness = await bootQuotaHarness();

    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    const baselineQuota = quotaCalls();
    const fires = harness.signalFires();

    const otherSession = { id: "s9", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro" };
    harness.sessions.byId.set("s9", otherSession);
    harness.emitSessionChanged(otherSession);
    expect(harness.signalFires()).toBe(fires);
    expect(quotaCalls()).toBe(baselineQuota);

    const unchanged = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.emitSessionChanged(unchanged);
    expect(harness.signalFires()).toBe(fires);
    expect(quotaCalls()).toBe(baselineQuota);

    const nextModel = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro-next", directory: "C:\\ws" };
    harness.sessions.routed = nextModel;
    harness.sessions.byId.set("s2", nextModel);
    harness.emitSessionChanged(nextModel);
    expect(harness.signalFires()).toBe(fires + 1);
    expect(quotaCalls()).toBe(baselineQuota);

    const providerSwitch = await bootQuotaHarness({ quota: { entries: [quotaEntry()], text: "" }, routeSession: { id: "s1", providerId: "opencode", modelId: "gpt-5" } });
    const switchQuotaCalls = () => providerSwitch.rpcCalls.filter((call) => call.method === "quota").length;
    expect(switchQuotaCalls()).toBe(0);
    const switchFires = providerSwitch.signalFires();

    const ontoAgy = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    providerSwitch.sessions.routed = ontoAgy;
    providerSwitch.sessions.byId.set("s1", ontoAgy);
    providerSwitch.emitSessionChanged(ontoAgy);
    await flushMicrotasks();
    expect(providerSwitch.signalFires()).toBeGreaterThan(switchFires);
    expect(switchQuotaCalls()).toBe(1);
  });

  test("background refreshQuota skips non-agy-client routed sessions while explicit quota runs", async () => {
    const harness = await bootQuotaHarness({
      quota: { entries: [quotaEntry()], text: "raw quota text" },
      routeSession: { id: "s1", providerId: "opencode", modelId: "gpt-5" },
    });

    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    expect(quotaCalls()).toBe(0);

    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(quotaCalls()).toBe(1);
    expect(harness.dialogOpens.at(-1)?.id).toBe("quota");
  });


  test("every rendered settingsRow includes a non-empty string id", async () => {
    const harness = createHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload({ availableMcpServers: [mcpServer("fs")], legacyOptionsNotice: "legacy options ignored", requiresRefresh: true })));
    harness.rpcHandlers.set("updateSettings", async () => {
      throw { type: "settings_error", data: { code: "storage_failed", message: "Settings storage is unavailable." } };
    });
    await boot(harness);
    const page = harness.settingsPages[0];
    findByKey(page.render(harness.view), "agy-gui-quota-pill-select").props.onChange({ value: "off" });
    await flushMicrotasks();

    const renderedRows = () =>
      collectNodes(page.render(harness.view)).filter((node) => node.type === "settingsRow");
    const rows = renderedRows();
    expect(rows.map((row) => row.props.key)).toEqual(expect.arrayContaining(["agy-notice-legacy", "agy-notice-error", "agy-mcp-codeMode-fs", "agy-mcp-mcpForward-fs"]));
    expect(rows.every((row) => typeof row.props.id === "string" && row.props.id.length > 0)).toBe(true);
    expect(rows.map((row) => row.props.id)).toEqual(expect.arrayContaining(["agy-notice-legacy", "agy-notice-error"]));

    const refreshHarness = await bootWithSettings();
    refreshHarness.emit("rpc.agy-client.settings_changed", settingsPayload({ requiresRefresh: true }));
    const refreshRows = collectNodes(refreshHarness.settingsPages[0].render(refreshHarness.view)).filter((node) => node.type === "settingsRow");
    expect(refreshRows.map((row) => row.props.key)).toContain("agy-notice-refresh");
    expect(refreshRows.find((row) => row.props.key === "agy-notice-refresh")?.props.id).toBe("agy-notice-refresh");

    const emptyHarness = await bootWithSettings();
    const emptyRows = collectNodes(emptyHarness.settingsPages[0].render(emptyHarness.view)).filter((node) => node.type === "settingsRow");
    expect(emptyRows.map((row) => row.props.key)).toContain("agy-mcp-forward-empty");
    expect(emptyRows.find((row) => row.props.key === "agy-mcp-forward-empty")?.props.id).toBe("agy-mcp-forward-empty");
  });

  test("settings page renders duplicate connections notice and clears it while keeping refresh notice", async () => {
    const notice = "  Duplicate Antigravity accounts detected; using the first.  ";
    const harness = await bootWithSettings({ duplicateConnectionsNotice: notice });
    const page = harness.settingsPages[0];
    const rowsWithKey = (key: string) => collectNodes(page.render(harness.view)).filter((node) => node.type === "settingsRow" && node.props.key === key);

    const duplicateRow = findByKey(page.render(harness.view), "agy-notice-duplicate-connections");
    expect(duplicateRow.props).toMatchObject({ id: "agy-notice-duplicate-connections", title: "Duplicate Antigravity accounts", description: "Duplicate Antigravity accounts detected; using the first." });

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ requiresRefresh: true, duplicateConnectionsNotice: notice }));
    await flushMicrotasks();
    expect(rowsWithKey("agy-notice-refresh")).toHaveLength(1);

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ requiresRefresh: false, changedKeys: [], duplicateConnectionsNotice: undefined }));
    await flushMicrotasks();
    expect(rowsWithKey("agy-notice-duplicate-connections")).toHaveLength(0);
    expect(rowsWithKey("agy-notice-refresh")).toHaveLength(1);
  });


  test("Models.SetBadges publishes once per signature and clears on reset, server switch, and quotaPill disable", async () => {
    let quotaEntries: any[] = [quotaEntry()];
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", quota: () => ({ entries: quotaEntries, text: "" }) });

    expect(harness.modelBadgesCalls).toEqual([[{ providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "82%", critical: false }]]);

    harness.emitModelsChanged();
    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry()], updatedAt: NOW + 1000 });
    expect(harness.modelBadgesCalls).toHaveLength(1);

    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry(undefined, undefined, 40)], updatedAt: NOW + 2000 });
    expect(harness.modelBadgesCalls.at(-1)).toEqual([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "40%", critical: false },
    ]);
    expect(harness.modelBadgesCalls).toHaveLength(2);
    quotaEntries = [quotaEntry(undefined, undefined, 40)];

    harness.emit("rpc.agy-client.session_reset", { sessionID: "s2" });
    expect(harness.modelBadgesCalls.at(-1)).toEqual([]);
    expect(harness.modelBadgesCalls).toHaveLength(3);
    await flushMicrotasks();
    expect(harness.modelBadgesCalls.at(-1)).toEqual([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "40%", critical: false },
    ]);

    quotaEntries = [];
    const callsBeforeSwitch = harness.modelBadgesCalls.length;
    harness.switchServer("server-b");
    expect(harness.modelBadgesCalls.at(-1)).toEqual([]);
    expect(harness.modelBadgesCalls).toHaveLength(callsBeforeSwitch + 1);
    await flushMicrotasks();
    expect(harness.modelBadgesCalls).toHaveLength(callsBeforeSwitch + 1);

    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry(undefined, undefined, 55)], updatedAt: NOW + 3000 });
    expect(harness.modelBadgesCalls.at(-1)).toEqual([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "55%", critical: false },
    ]);

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }));
    expect(harness.modelBadgesCalls.at(-1)).toEqual([]);
    expect(harness.composerPills[0].show({ sessionId: "s2" })).toBeNull();

    harness.dispose();
    expect(harness.disconnected).toContain("models-changed");
    expect(harness.disconnected).toContain("app-visibility");
  });

  test("App.VisibilityChanged pauses poll ticks while hidden and refreshes once on show, gated by Server.IsLive", async () => {
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a" });
    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    const baseline = quotaCalls();
    expect(baseline).toBe(1);

    harness.emitVisibility(false);
    await harness.advancePoll();
    expect(quotaCalls()).toBe(baseline);

    harness.setNow(NOW + 30_000);
    harness.emitVisibility(true);
    await flushMicrotasks();
    expect(quotaCalls()).toBe(baseline);

    harness.setNow(NOW + 60_000);
    harness.emitVisibility(false);
    harness.emitVisibility(true);
    await flushMicrotasks();
    expect(quotaCalls()).toBe(baseline + 1);

    await harness.advancePoll();
    expect(quotaCalls()).toBe(baseline + 2);

    harness.setServerLive(false);
    await harness.advancePoll();
    expect(quotaCalls()).toBe(baseline + 2);

    harness.setNow(NOW + 120_000);
    harness.emitVisibility(false);
    harness.emitVisibility(true);
    await flushMicrotasks();
    expect(quotaCalls()).toBe(baseline + 2);

    findByKey(harness.composerPills[0].renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    expect(quotaCalls()).toBe(baseline + 3);

    harness.setServerLive(true);
    harness.setNow(NOW + 180_000);
    harness.emitVisibility(false);
    harness.emitVisibility(true);
    await flushMicrotasks();
    expect(quotaCalls()).toBe(baseline + 4);

    harness.dispose();
    expect(harness.disconnected).toContain("app-visibility");
  });

  test("Notifications.Notify fires on block transitions and auto-update availability with dedupe ids", async () => {
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", ...pluginOptions() });
    expect(harness.notifications).toEqual([]);

    emitState(harness, "cooldown");
    expect(harness.notifications).toEqual([{ id: "agy-client.block.server-a.cooldown", title: "Antigravity paused", body: "Antigravity requests and quota checks are paused during cooldown.", sessionId: "s2", server: "server-a" }]);
    expect("variant" in harness.notifications[0]).toBe(false);
    expect("sound" in harness.notifications[0]).toBe(false);

    emitState(harness, "cooldown", { untilMs: NOW + 30000 });
    expect(harness.notifications).toHaveLength(1);

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    await flushMicrotasks();
    expect(harness.notifications.at(-1)).toEqual({ id: "agy-client.block.server-a.none", title: "Antigravity resumed", body: "Antigravity requests and quota checks are active again.", sessionId: "s2", server: "server-a" });

    emitState(harness, "tos_disabled");
    expect(harness.notifications.at(-1)).toEqual({ id: "agy-client.block.server-a.tos_disabled", title: "Antigravity paused", body: "Google disabled Antigravity on this account for a Terms of Service violation. Switch accounts with /connect or check /agy-status.", sessionId: "s2", server: "server-a", variant: "error" });
    expect("sound" in harness.notifications.at(-1)).toBe(false);

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    await flushMicrotasks();
    const autoCheck = (harness.taskHandles as any[]).find((handle: any) => typeof handle.run === "function" && handle.seconds === 1.5) as any;
    expect(autoCheck).toBeDefined();
    autoCheck.run();
    await flushMicrotasks();
    expect(harness.notifications.at(-1)).toEqual({ id: "agy-client.update.9.9.9", title: "Antigravity Update Available", body: "Antigravity plugin update available (9.9.9).", sessionId: "s2", server: "server-a" });
    expect("sound" in harness.notifications.at(-1)).toBe(false);
  });

  test("Notifications.Notify omits stale state.quotaServerKey when currentServerKey() is empty", async () => {
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", ...pluginOptions() });

    expect(harness.storeMemory("agy-quota-state-v1").quotaServerKey).toBe("server-a");
    expect(harness.notifications).toEqual([]);

    harness.setServerKeyWithoutChanged("");
    const autoCheck = (harness.taskHandles as any[]).find((handle: any) => typeof handle.run === "function" && handle.seconds === 1.5) as any;
    expect(autoCheck).toBeDefined();
    autoCheck.run();
    await flushMicrotasks();

    expect(harness.notifications).toEqual([{ id: "agy-client.update.9.9.9", title: "Antigravity Update Available", body: "Antigravity plugin update available (9.9.9).", sessionId: "s2" }]);
    expect("server" in harness.notifications[0]).toBe(false);
    expect(harness.storeMemory("agy-quota-state-v1").quotaServerKey).toBe("server-a");
  });


  test("Rune pill uses I18n Date and Number formatters when present and manual formatting otherwise", async () => {
    const day = 24 * 60 * 60 * 1000;
    const resetMs = NOW + 2 * day;
    const entries = [quotaEntry("gemini-weekly", "Gemini Weekly", 82, { resetTimeIso: new Date(resetMs).toISOString() })];
    const harness = await bootQuotaHarness({
      hostServices: true,
      serverKey: "server-a",
      i18nDate: (ms: number, style: string) => `DATE:${style}:${ms}`,
      i18nNumber: (value: number, format?: any) => (format?.style === "percent" ? `PCT:${value}` : String(value)),
      quota: { entries, text: "" },
    });

    expect("rows" in harness.composerPills[0].show({ sessionId: "s2" })).toBe(false);
    expect(harness.i18nDateCalls).toEqual([]);
    expect(harness.i18nNumberCalls).toEqual([]);

    const menu = harness.composerPills[0].renderMenu(harness.view, { sessionId: "s2" });
    const subTexts = collectNodes(findByKey(menu, "agy-pill-row-sub-bucket-0")).filter((node) => node.type === "text");
    expect(subTexts.map((node) => node.props.text)).toEqual(["2d", `DATE:monthDayTime:${resetMs}`]);
    const quotaTexts = collectNodes(findByKey(menu, "agy-pill-action-quota")).filter((node) => node.type === "text");
    expect(quotaTexts.map((node) => node.props.text)).toContain(`Updated DATE:time:${NOW}`);
    expect(harness.i18nDateCalls).toContainEqual({ ms: NOW, style: "time" });
    expect(harness.i18nDateCalls).toContainEqual({ ms: resetMs, style: "monthDayTime" });
    expect(harness.i18nNumberCalls).toContainEqual({ value: 0.82, format: { style: "percent", maxFraction: 0 } });
    const topTexts = collectNodes(findByKey(menu, "agy-pill-row-top-bucket-0")).filter((node) => node.type === "text");
    expect(topTexts.map((node) => node.props.text)).toEqual(["Gemini Weekly", "PCT:0.82"]);

    const fallbackHarness = await bootQuotaHarness({ quota: { entries, text: "" } });

    const fallbackView = fallbackHarness.composerPills[0].show({ sessionId: "s2" });
    expect("rows" in fallbackView).toBe(false);
    const fallbackMenu = fallbackHarness.composerPills[0].renderMenu(fallbackHarness.view, { sessionId: "s2" });
    const fallbackTopTexts = collectNodes(findByKey(fallbackMenu, "agy-pill-row-top-bucket-0")).filter((node) => node.type === "text");
    expect(fallbackTopTexts.map((node) => node.props.text)).toEqual(["Gemini Weekly", "82%"]);
    const fallbackSubTexts = collectNodes(findByKey(fallbackMenu, "agy-pill-row-sub-bucket-0")).filter((node) => node.type === "text");
    expect(fallbackSubTexts.map((node) => node.props.text)).toEqual(["2d", "16 Nov 22:13"]);
    const fallbackQuotaTexts = collectNodes(findByKey(fallbackMenu, "agy-pill-action-quota")).filter((node) => node.type === "text");
    expect(fallbackQuotaTexts.map((node) => node.props.text)).toContain("Updated 22:13");
  });

  test("Composer.PickerChanged republishes badges on model picker open and refreshes quota only when stale", async () => {
    const harness = await bootQuotaHarness({
      hostServices: true,
      serverKey: "server-a",
      quota: { entries: [quotaEntry(), quotaEntry("claude-sonnet", "Claude Sonnet", 70)], text: "" },
    });

    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    expect(quotaCalls()).toBe(1);
    expect(harness.modelBadgesCalls).toEqual([[{ providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "82%", critical: false }]]);

    harness.setModels([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", free: false, paid: false },
      { providerId: PROVIDER_ID, modelId: "claude-sonnet-4", name: "Claude Sonnet 4", free: false, paid: false },
      { providerId: "opencode", modelId: "gpt-5", name: "GPT-5", free: false, paid: false },
    ]);

    harness.emitPickerChanged("agent");
    await flushMicrotasks();
    expect(harness.modelBadgesCalls).toHaveLength(1);
    expect(quotaCalls()).toBe(1);

    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(harness.modelBadgesCalls).toHaveLength(2);
    expect(harness.modelBadgesCalls.at(-1)).toEqual([{ providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "82%", critical: false }, { providerId: PROVIDER_ID, modelId: "claude-sonnet-4", label: "70%", critical: false }]);
    expect(quotaCalls()).toBe(1);

    harness.setNow(NOW + 59_999);
    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(quotaCalls()).toBe(1);

    harness.setNow(NOW + 60_000);
    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(quotaCalls()).toBe(2);

    harness.setNow(NOW + 60_000 + 61_000);
    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(quotaCalls()).toBe(3);

    harness.dispose();
    expect(harness.disconnected).toContain("composer-picker");

    harness.setNow(NOW + 600_000);
    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(quotaCalls()).toBe(3);
  });

  test("ComposerPill menu memo key tracks I18n locale and Theme current and dark changes", async () => {
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", localeId: "en", themeId: "default", themeDark: false });

    const pill = harness.composerPills[0];
    const versions = () =>
      harness.memoCalls.filter((call) => call.key === "agy-quota-pill-menu-s2").map((call) => call.version);

    pill.renderMenu(harness.view, { sessionId: "s2" });
    pill.renderMenu(harness.view, { sessionId: "s2" });
    expect(versions()).toHaveLength(2);
    expect(versions()[1]).toBe(versions()[0]);
    expect(versions()[0]).toContain("en|default:false");

    harness.setLocale("de");
    pill.renderMenu(harness.view, { sessionId: "s2" });
    expect(versions()).toHaveLength(3);
    expect(versions()[2]).not.toBe(versions()[1]);
    expect(versions()[2]).toContain("de|default:false");

    harness.setTheme({ dark: true });
    pill.renderMenu(harness.view, { sessionId: "s2" });
    expect(versions()).toHaveLength(4);
    expect(versions()[3]).not.toBe(versions()[2]);
    expect(versions()[3]).toContain("de|default:true");

    harness.setTheme({ id: "midnight" });
    pill.renderMenu(harness.view, { sessionId: "s2" });
    expect(versions()).toHaveLength(5);
    expect(versions()[4]).not.toBe(versions()[3]);
    expect(versions()[4]).toContain("de|midnight:true");
  });

  test("titlebar update item hides when up to date, shows busy states, and runs the update flow", async () => {
    const harness = await bootQuotaHarness({ ...pluginOptions(), routeSession: false });

    expect(harness.titlebarItems).toHaveLength(1);
    const item = harness.titlebarItems[0];
    expect(item.id).toBe("update");
    expect(item.alwaysInTitlebar).toBe(true);
    expect(item.show()).toBeUndefined();
    expect(harness.titlebarContributions).toHaveLength(1);
    const contribution = harness.titlebarContributions[0];
    expect(contribution.refreshCount).toBe(0);

    const autoCheck = harness.taskHandles.find((handle: any) => typeof handle.run === "function") as any;
    expect(autoCheck.seconds).toBe(1.5);
    const firesBefore = harness.signalFires();
    autoCheck.run();
    await flushMicrotasks();

    expect(item.show()).toEqual({ label: "Update Antigravity", title: "Install available opencode-agy-client update", busy: false });
    expect(contribution.refreshCount).toBe(3);
    expect(harness.signalFires() - firesBefore).toBe(3);

    expect(harness.toastShows).toHaveLength(1);
    harness.toastShows[0].spec.actions[0].run();
    expect(item.show()).toEqual({ label: "Updating Antigravity...", title: "Updating opencode-agy-client", busy: true });
    await flushMicrotasks();
    expect(item.show()).toBeUndefined();
    expect(harness.requestCalls.map((call) => call.path)).toEqual(["/api/plugin", "/api/plugin/check", "/api/plugin/update"]);

    const refreshesBeforeRun = contribution.refreshCount;
    item.run();
    await flushMicrotasks();
    expect(harness.requestCalls.map((call) => call.path)).toEqual(["/api/plugin", "/api/plugin/check", "/api/plugin/update", "/api/plugin", "/api/plugin/check", "/api/plugin/update"]);
    expect(harness.confirmCalls).toHaveLength(1);
    expect(item.show()).toBeUndefined();
    expect(contribution.refreshCount).toBeGreaterThan(refreshesBeforeRun);
  });

  test("same-server RoutedChanged and VisibilityChanged skip redundant quota RPCs within 60 s and refresh when stale or on server switch", async () => {
    const harness = createHarness({ hostServices: true, serverKey: "server-1" });
    harness.sessions.routed = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-4-neon", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    let quotaCalls = 0;
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({
        entries: [{ name: "gemini-4-neon", label: "Gemini 4 Neon", percentRemaining: 80 }],
        text: "",
      });
    });
    await boot(harness);
    expect(quotaCalls).toBe(1);

    // Within 60 s on the same server, RoutedChanged and VisibilityChanged skip redundant quota RPCs.
    harness.setNow(NOW + 30_000);
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(quotaCalls).toBe(1);

    harness.setNow(NOW + 59_999);
    harness.emitVisibility(false);
    harness.emitVisibility(true);
    await flushMicrotasks();
    expect(quotaCalls).toBe(1);

    // At >= 60 s, VisibilityChanged triggers a refresh.
    harness.setNow(NOW + 60_000);
    harness.emitVisibility(false);
    harness.emitVisibility(true);
    await flushMicrotasks();
    expect(quotaCalls).toBe(2);

    // At >= 60 s after the previous refresh, RoutedChanged triggers a refresh.
    harness.setNow(NOW + 120_000);
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(quotaCalls).toBe(3);

    // Server switch always refreshes even within 60 s.
    harness.setNow(NOW + 125_000);
    harness.setServerKeyWithoutChanged("server-2");
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(quotaCalls).toBe(4);
  });

  test("single-flight refreshQuota(false), domain signal isolation, capsule-only show(), single rpc.agy-client. subscription, and lazy ctx.services", async () => {
    const harness = createHarness({ hostServices: true, serverKey: "server-a", localeId: "en", themeId: "default", themeDark: false });
    const pendingQuotas: Array<(value: any) => void> = [];
    harness.rpcHandlers.set("quota", () => new Promise((resolve) => { pendingQuotas.push(resolve); }));
    routeSession(harness, "s2");
    await boot(harness);

    expect(harness.eventSubscriptions().filter((k) => k.startsWith("rpc.agy-client"))).toEqual(["rpc.agy-client."]);
    for (const lazyName of ["Dialog", "Toast", "Notifications", "I18n", "Theme"]) {
      expect(harness.getServiceCalls).not.toContain(lazyName);
    }
    expect(harness.lazyServiceReads).toEqual([]);

    expect(pendingQuotas).toHaveLength(1);
    harness.emitRoutedChanged();
    harness.emitSessionChanged({ id: "s2", providerId: "other", modelId: "m1", directory: "C:\\ws" });
    harness.emitSessionChanged({ id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" });
    harness.emitVisibility(false);
    harness.emitVisibility(true);
    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(pendingQuotas).toHaveLength(1);

    harness.setConnected(false);
    harness.setConnected(true);
    await flushMicrotasks();
    expect(pendingQuotas).toHaveLength(2);

    pendingQuotas[0]!(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 10 }], text: "" }));
    pendingQuotas[1]!(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 80 }], text: "" }));
    await flushMicrotasks();

    const pill = harness.composerPills[0];
    const capsule = pill.show({ sessionId: "s2" });
    expect(capsule).toEqual({ label: "AGY 80%", icon: "antigravity", title: "Antigravity" });
    expect("rows" in capsule).toBe(false);
    expect(harness.i18nDateCalls).toEqual([]);
    expect(harness.i18nNumberCalls).toEqual([]);

    const settingsPage = harness.settingsPages[0];
    const settingsVersion = () => {
      settingsPage.render(harness.view);
      return harness.memoCalls.filter((c) => c.key === "agy-settings-desktop-tui-section").at(-1)?.version;
    };
    const menuVersion = () => {
      pill.renderMenu(harness.view, { sessionId: "s2" });
      return harness.memoCalls.filter((c) => c.key === "agy-quota-pill-menu-s2").at(-1)?.version;
    };

    const settingsBefore = settingsVersion();
    const menuBefore = menuVersion();

    // Background quota update bumps menu memo version, not settings memo version.
    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 75 }],
      updatedAt: NOW + 10_000,
    });
    expect(settingsVersion()).toBe(settingsBefore);
    expect(menuVersion()).not.toBe(menuBefore);

    // Settings update bumps settings memo version, not menu memo version.
    const menuAfterQuota = menuVersion();
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { commands: false } } }));
    expect(settingsVersion()).not.toBe(settingsBefore);
    expect(menuVersion()).toBe(menuAfterQuota);

    // Silent background poll with existing entries does not flip quotaLoading or trigger an extra fire before RPC resolves.
    const firesBeforeSilentPoll = harness.signalFires();
    harness.setNow(NOW + 70_000);
    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(pendingQuotas).toHaveLength(3);
    expect(harness.signalFires()).toBe(firesBeforeSilentPoll);
    pendingQuotas[2]!(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 70 }], text: "" }));
    await flushMicrotasks();
    expect(harness.signalFires() - firesBeforeSilentPoll).toBe(1);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 70%");
  });

  test("quota bridge editor edits rebuild only the quota bridge memo", async () => {
    const harness = await bootWithSettings({
      quotaBridgePort: { port: 8123, source: "storage", readOnly: false },
    });
    const page = harness.settingsPages[0];
    const lastVersion = (key: string) => harness.memoCalls.filter((c) => c.key === key).at(-1)?.version;
    const versions = () => {
      page.render(harness.view);
      return {
        desktop: lastVersion("agy-settings-desktop-tui-section"),
        codeMode: lastVersion("agy-settings-code-mode-section"),
        forward: lastVersion("agy-settings-forward-section"),
        bridge: lastVersion("agy-settings-quota-bridge-section"),
      };
    };
    const texts = (tree: any) => collectNodes(tree).filter((node) => node.type === "text").map((node) => node.props.text);
    const before = versions();

    const portField = findByKey(page.render(harness.view), "agy-quota-bridge-port-field");
    portField.props.editor.SetText("70000");
    const treeAfterPort = page.render(harness.view);
    const afterPort = versions();
    expect(afterPort.desktop).toBe(before.desktop);
    expect(afterPort.codeMode).toBe(before.codeMode);
    expect(afterPort.forward).toBe(before.forward);
    expect(afterPort.bridge).not.toBe(before.bridge);
    expect(findByKey(treeAfterPort, "agy-quota-bridge-port-field").props.invalid).toBe(true);
    expect(texts(treeAfterPort)).toContain("Enter a whole number from 1 to 65535, or leave empty (or 0) for automatic.");
    expect(collectNodes(treeAfterPort).filter((node) => node.type === "settingsList").map((node) => node.props.title)).toEqual(SECTION_TITLES);

    const tokenField = findByKey(page.render(harness.view), "agy-quota-bridge-token-field");
    tokenField.props.editor.SetText("short");
    const afterToken = versions();
    expect(afterToken.desktop).toBe(before.desktop);
    expect(afterToken.codeMode).toBe(before.codeMode);
    expect(afterToken.forward).toBe(before.forward);
    expect(afterToken.bridge).not.toBe(afterPort.bridge);
    expect(texts(page.render(harness.view))).toContain("Quota bridge token must be at least 32 characters.");
  });

  test("manual pill refresh and quota dialog reuse an in-flight quota RPC for the same session and server", async () => {
    const harness = createHarness({ hostServices: true, serverKey: "server-a" });
    const pending: Array<{ resolve: (value: any) => void; reject: (err: any) => void }> = [];
    harness.rpcHandlers.set("quota", () => new Promise<any>((resolve, reject) => { pending.push({ resolve, reject }); }));
    routeSession(harness, "s2");
    await boot(harness);
    expect(pending).toHaveLength(1);

    const pill = harness.composerPills[0];
    const clickQuota = () => {
      findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    };
    const rowTexts = () => collectNodes(findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota")).filter((node) => node.type === "text").map((node) => node.props.text);
    const quotaRpcCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;

    clickQuota();
    await flushMicrotasks();
    expect(pending).toHaveLength(1);
    expect(quotaRpcCalls()).toBe(1);
    expect(rowTexts()).toContain("Refreshing…");

    pending[0]!.resolve(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 60 }], text: "" }));
    await flushMicrotasks();
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 60%");
    expect(rowTexts()).toContain("Updated");
    expect(harness.popoverCloses).toEqual([]);

    clickQuota();
    await flushMicrotasks();
    expect(pending).toHaveLength(2);
    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(pending).toHaveLength(2);
    expect(quotaRpcCalls()).toBe(2);
    pending[1]!.resolve(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 40 }], text: "raw" }));
    await flushMicrotasks();
    expect(harness.dialogOpens.at(-1)?.id).toBe("quota");
    expect(harness.dialogOpens.at(-1)?.data.text).toContain("40%");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 40%");

    clickQuota();
    await flushMicrotasks();
    expect(pending).toHaveLength(3);
    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(pending).toHaveLength(3);
    const toastsBefore = harness.toasts.length;
    pending[2]!.reject({ message: "Quota request failed." });
    await flushMicrotasks();
    expect(harness.toasts.slice(toastsBefore)).toEqual([{ level: "error", args: ["Antigravity Quota", "Quota request failed."] }]);
    expect(harness.dialogOpens.filter((dialog) => dialog.id === "quota")).toHaveLength(1);
  });

  test("publishModelBadges reuses the cached catalog until Models.Changed or the picker reopens", async () => {
    const harness = createHarness({ hostServices: true, serverKey: "server-a" });
    harness.rpcHandlers.set("quota", async () => rpcOutput({
      entries: [
        { name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 },
        { name: "claude-sonnet", label: "Claude Sonnet", percentRemaining: 70 },
      ],
      text: "",
    }));
    routeSession(harness, "s2");
    await boot(harness);

    expect(harness.modelBadgesCalls).toEqual([[{ providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "82%", critical: false }]]);
    expect(harness.modelListCallCount()).toBe(1);

    harness.emit("rpc.agy-client.quota_updated", {
      entries: [
        { name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 },
        { name: "claude-sonnet", label: "Claude Sonnet", percentRemaining: 70 },
      ],
      updatedAt: NOW + 1000,
    });
    expect(harness.modelListCallCount()).toBe(1);
    expect(harness.modelBadgesCalls).toHaveLength(1);

    harness.setModels([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", free: false, paid: false },
      { providerId: PROVIDER_ID, modelId: "claude-sonnet-4", name: "Claude Sonnet 4", free: false, paid: false },
      { providerId: "opencode", modelId: "gpt-5", name: "GPT-5", free: false, paid: false },
    ]);
    harness.emit("rpc.agy-client.quota_updated", {
      entries: [
        { name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 40 },
        { name: "claude-sonnet", label: "Claude Sonnet", percentRemaining: 70 },
      ],
      updatedAt: NOW + 2000,
    });
    expect(harness.modelListCallCount()).toBe(1);
    expect(harness.modelBadgesCalls.at(-1)).toEqual([{ providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "40%", critical: false }]);

    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(harness.modelListCallCount()).toBe(2);
    expect(harness.modelBadgesCalls.at(-1)).toEqual([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "40%", critical: false },
      { providerId: PROVIDER_ID, modelId: "claude-sonnet-4", label: "70%", critical: false },
    ]);

    harness.setModels([
      { providerId: PROVIDER_ID, modelId: "claude-sonnet-4", name: "Claude Sonnet 4", free: false, paid: false },
    ]);
    harness.emitModelsChanged();
    expect(harness.modelListCallCount()).toBe(3);
    expect(harness.modelBadgesCalls.at(-1)).toEqual([{ providerId: PROVIDER_ID, modelId: "claude-sonnet-4", label: "70%", critical: false }]);
  });

  test("switching sessions on the same server coalesces onto the in-flight quota RPC and updates the active session", async () => {
    const harness = createHarness({ hostServices: true, serverKey: "server-a" });
    const pending: Array<(value: any) => void> = [];
    harness.setModels([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", free: false, paid: false },
    ]);
    harness.rpcHandlers.set("quota", () => new Promise((resolve) => { pending.push(resolve); }));
    routeSession(harness, "s1");
    const session2 = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", session2);
    await boot(harness);
    expect(pending).toHaveLength(1);

    harness.sessions.routed = session2;
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(pending).toHaveLength(1);
    expect(harness.rpcCalls.filter((call) => call.method === "quota")).toHaveLength(1);
    expect(harness.composerPills[0].show({ sessionId: "s2" })?.label).toBe("AGY …");

    pending[0]!(rpcOutput({
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 64 }],
      text: "",
    }));
    await flushMicrotasks();

    expect(harness.composerPills[0].show({ sessionId: "s2" })?.label).toBe("AGY 64%");
    expect(harness.storeMemory("agy-quota-state-v1").quotaSessionId).toBe("s2");
    expect(harness.modelBadgesCalls.at(-1)).toEqual([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "64%", critical: false },
    ]);
  });

  test("background refreshQuota skips rpc.quota when gui.quotaPill is \"off\" while manual Show quota still fetches", async () => {
    const harness = createHarness({ hostServices: true, serverKey: "server-a" });
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "off" } } })));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 77 }],
        text: "raw quota",
      });
    });
    routeSession(harness, "s1");
    await boot(harness);
    const afterBoot = quotaCalls;

    harness.setNow(NOW + 65_000);
    harness.emitRoutedChanged();
    harness.emitVisibility(false);
    harness.emitVisibility(true);
    harness.emitPickerChanged("model");
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(afterBoot);

    // Manual quota command still fetches when gui.quotaPill is "off".
    await harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(quotaCalls).toBe(afterBoot + 1);
    expect(harness.dialogOpens.at(-1)?.id).toBe("quota");

    // Re-enabling quotaPill resumes background polling.
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "auto" } } }));
    harness.setNow(NOW + 130_000);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(afterBoot + 2);
  });

  test("background refreshQuota waits for the first snapshot and manual quota still fetches while the pill is off", async () => {
    const harness = createHarness({ hostServices: true, serverKey: "server-a" });
    let quotaCalls = 0;
    let resolveSettings: ((value: any) => void) | undefined;
    harness.rpcHandlers.set("getSettings", () => new Promise((resolve) => { resolveSettings = resolve; }));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 77 }], text: "raw quota" });
    });
    routeSession(harness, "s1");
    await boot(harness);
    expect(quotaCalls).toBe(0);

    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(quotaCalls).toBe(0);

    resolveSettings!(rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "off" } } })));
    await flushMicrotasks();
    expect(quotaCalls).toBe(0);

    await harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(quotaCalls).toBe(1);
    expect(harness.dialogOpens.at(-1)?.id).toBe("quota");
  });

  test("applyQuota persists quota memory exactly once per quota update", async () => {
    const harness = await bootWithSettings();
    routeSession(harness, "s2");
    const setsBefore = harness.storeMemorySets("agy-quota-state-v1");

    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 64 }],
      updatedAt: NOW + 5_000,
    });

    expect(harness.storeMemorySets("agy-quota-state-v1")).toBe(setsBefore + 1);
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaSessionId: "s2",
      quotaUpdatedAt: NOW + 5_000,
      quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 64 }],
    });
  });

  test("duplicate settings_changed content is skipped by commitSnapshot while changed content reapplies", async () => {
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", quota: { entries: [], text: "" }, routeSession: "s1" });

    const page = harness.settingsPages[0];
    const needsRefreshNotice = () => collectNodes(page.render(harness.view)).some((node) => node.props?.title === "Active sessions need refresh");
    expect(needsRefreshNotice()).toBe(false);

    const eventPayload = { ...settingsPayload(), requiresRefresh: true, changedKeys: ["gui.quotaPill"] };
    harness.emit("rpc.agy-client.settings_changed", eventPayload);
    expect(needsRefreshNotice()).toBe(true);

    await harness.commands.find((command) => command.id === "refresh").run();
    await flushMicrotasks();
    expect(needsRefreshNotice()).toBe(false);

    harness.emit("rpc.agy-client.settings_changed", { ...eventPayload, updatedAt: NOW + 999_000 });
    expect(needsRefreshNotice()).toBe(false);

    harness.emit("rpc.agy-client.settings_changed", { ...eventPayload, updatedAt: NOW + 999_000, changedKeys: ["gui.commands"] });
    expect(needsRefreshNotice()).toBe(true);
  });

  test("gui.quotaPill always shows pill and popover on non-AGY sessions, polls on non-AGY sessions, and preserves cooldown/ToS pause", async () => {
    let quotaCalls = 0;
    const harness = await bootQuotaHarness({
      hostServices: true,
      serverKey: "server-a",
      settings: { effective: { gui: { quotaPill: "always" } } },
      quota: () => { quotaCalls += 1; return { entries: [quotaEntry("gemini-3-pro", "Gemini 3 Pro", 84), quotaEntry("claude-sonnet-4-5", "Claude Sonnet 4.5", 29)], text: "raw quota" }; },
      routeSession: { id: "s-other", providerId: "google-ai-plan", modelId: "gemini-3-pro" },
    });

    expect(quotaCalls).toBe(1);
    const pill = harness.composerPills[0];
    const capsule = pill.show({ sessionId: "s-other" });
    expect(capsule).not.toBeNull();
    // Non-AGY session ignores modelID and displays the lowest remaining AGY bucket.
    expect(capsule.label).toBe("AGY 29%");

    const menuNodes = collectNodes(pill.renderMenu(harness.view, { sessionId: "s-other" }));
    expect(menuNodes.some((n) => n.props?.key === "agy-pill-row-bucket-0")).toBe(true);
    expect(menuNodes.some((n) => n.props?.key === "agy-pill-row-bucket-1")).toBe(true);
    expect(menuNodes.some((n) => n.props?.key === "agy-pill-action-quota")).toBe(true);

    // Account-wide quota stays visible on another non-AGY session on the same server.
    harness.sessions.byId.set("s-other-2", { id: "s-other-2", providerId: "anthropic", modelId: "claude-sonnet-4-5", directory: "C:\\ws" });
    expect(pill.show({ sessionId: "s-other-2" })?.label).toBe("AGY 29%");

    // Background polling runs on non-AGY sessions when visible and unblocked.
    harness.setNow(NOW + 65_000);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(2);

    // Window-visibility pause still suppresses polling.
    harness.emitVisibility(false);
    harness.setNow(NOW + 130_000);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(2);
    harness.emitVisibility(true);
    await flushMicrotasks();
    expect(quotaCalls).toBe(3);

    // Cooldown block still suppresses polling and updates the non-AGY pill badge.
    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 190_000, message: "Antigravity cooldown active." }, "server-a");
    expect(pill.show({ sessionId: "s-other" })?.label).toBe("AGY paused · 1m");
    harness.setNow(NOW + 180_000);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(3);

    // Switching to "auto" hides the non-AGY pill again.
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "auto" } } }), "server-a");
    expect(pill.show({ sessionId: "s-other" })).toBeNull();
  });

  test("quota poll timer aligns to cooldown expiry under 300s and stays at 300s when unblocked or blocked over 300s", async () => {
    let quotaCalls = 0;
    const harness = await bootQuotaHarness({
      hostServices: true,
      serverKey: "server-a",
      routeSession: "s1",
      quota: () => { quotaCalls += 1; return { entries: [quotaEntry()], text: "" }; },
    });
    expect(quotaCalls).toBe(1);
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([300]);
    const firstTimer = activePollDelays(harness)[0]!;

    // Active cooldown expiring in 65s: the prior timer is cancelled and replaced by ~66s, no refresh while blocked.
    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 65_000, message: "Antigravity cooldown active." }, "server-a");
    await flushMicrotasks();
    expect(firstTimer.cancelled).toBe(true);
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([66]);
    expect(pollDelays(harness).filter((handle) => !handle.cancelled && !handle.fired)).toHaveLength(1);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(1);
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([66]);

    // After expiry the poll fires refreshQuota(false) and returns to the 300s interval.
    harness.setNow(NOW + 66_000);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(2);
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([300]);

    // Long block (6h) keeps the 300s interval and suppresses refresh.
    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 66_000 + 6 * 60 * 60 * 1000, message: "Antigravity cooldown active." }, "server-a");
    await flushMicrotasks();
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([300]);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(2);
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([300]);
    expect(activePollDelays(harness)).toHaveLength(1);

    harness.dispose();
  });

  test("duplicate RoutedChanged on an unchanged route or active same-session flight skips duplicate quota signals and RPCs", async () => {
    const harness = createHarness({ hostServices: true, serverKey: "server-a" });
    const pending: Array<(value: any) => void> = [];
    let quotaCalls = 0;
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      return new Promise((resolve) => pending.push(resolve));
    });
    routeSession(harness, "s1");
    await boot(harness);
    expect(quotaCalls).toBe(1);

    const firesDuringFlight = harness.signalFires();
    harness.emitRoutedChanged();
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(quotaCalls).toBe(1);
    expect(pending).toHaveLength(1);
    expect(harness.signalFires()).toBe(firesDuringFlight);

    pending[0]!(rpcOutput({
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
      text: "",
    }));
    await flushMicrotasks();
    const firesAfterQuota = harness.signalFires();
    harness.setNow(NOW + 30_000);
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(quotaCalls).toBe(1);
    expect(harness.signalFires()).toBe(firesAfterQuota);
  });

  test("settings_changed commits content changes sharing updatedAt and dedupes identical snapshots", async () => {
    let quotaCalls = 0;
    const harness = await bootQuotaHarness({
      hostServices: true,
      serverKey: "server-a",
      routeSession: "s1",
      quota: () => { quotaCalls += 1; return { entries: [quotaEntry()], text: "" }; },
    });
    const page = harness.settingsPages[0];
    const pillSelect = () => findByKey(page.render(harness.view), "agy-gui-quota-pill-select").props.value;
    const hasKey = (key: string) => collectNodes(page.render(harness.view)).some((node) => node.props?.key === key);
    expect(pillSelect()).toBe("auto");
    expect(quotaCalls).toBe(1);

    const updated = settingsPayload({ effective: { gui: { quotaPill: "off" } } });
    harness.emit("rpc.agy-client.settings_changed", updated);
    expect(pillSelect()).toBe("off");
    harness.emit("rpc.agy-client.settings_changed", { ...updated, updatedAt: NOW + 5_000 });
    expect(pillSelect()).toBe("off");
    expect(quotaCalls).toBe(1);

    const notice = "Duplicate Antigravity accounts detected; using the first.";
    harness.emit(
      "rpc.agy-client.settings_changed",
      settingsPayload({ effective: { gui: { quotaPill: "off" } }, duplicateConnectionsNotice: notice, updatedAt: NOW + 5_000 }),
    );
    expect(findByKey(page.render(harness.view), "agy-notice-duplicate-connections").props.description).toBe(notice);

    const refreshEvent = settingsPayload({
      effective: { gui: { quotaPill: "off" } },
      duplicateConnectionsNotice: notice,
      requiresRefresh: true,
      changedKeys: ["gui.quotaPill"],
      updatedAt: NOW + 10_000,
    });
    harness.emit("rpc.agy-client.settings_changed", refreshEvent);
    expect(hasKey("agy-notice-refresh")).toBe(true);
    await harness.commands.find((command) => command.id === "refresh").run();
    await flushMicrotasks();
    expect(hasKey("agy-notice-refresh")).toBe(false);

    harness.emit("rpc.agy-client.settings_changed", { ...refreshEvent, updatedAt: NOW + 20_000 });
    expect(hasKey("agy-notice-refresh")).toBe(false);

    harness.emit(
      "rpc.agy-client.settings_changed",
      settingsPayload({ effective: { gui: { quotaPill: "off" } }, updatedAt: NOW + 20_000 }),
    );
    expect(hasKey("agy-notice-duplicate-connections")).toBe(false);

    harness.emit(
      "rpc.agy-client.settings_changed",
      settingsPayload({
        effective: { gui: { quotaPill: "off" } },
        availableMcpServers: [
          { name: "fs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true, disabled: false, codemode: true },
        ],
        updatedAt: NOW + 20_000,
      }),
    );
    expect(hasKey("agy-mcp-codeMode-fs")).toBe(true);
    expect(quotaCalls).toBe(1);
  });

  test("stableStringify uses deterministic code-unit key ordering for snapshot dedupe", async () => {
    const initSource = readFileSync(path.join(runeDir, "init.js"), "utf8");
    expect(initSource).not.toMatch(/function stableStringify\(/);
    const stableStringify = helpers.stableStringify as (value: unknown) => string;
    expect(String(stableStringify)).not.toContain("localeCompare");
    expect(stableStringify({ a: 1, B: 2, _c: 3, Z: 4 })).toBe('{"B":2,"Z":4,"_c":3,"a":1}');
    expect(stableStringify({ Z: 4, a: 1, _c: 3, B: 2 })).toBe(stableStringify({ a: 1, B: 2, _c: 3, Z: 4 }));
    expect(stableStringify({ nested: [{ b: 1, A: 2 }, null, undefined] })).toBe('{"nested":[{"A":2,"b":1},null,null]}');

    let quotaCalls = 0;
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", routeSession: "s1", quota: () => { quotaCalls += 1; return { entries: [quotaEntry()], text: "" }; } });
    const base = settingsPayload({ effective: { gui: { quotaPill: "auto", commands: true } } });
    const reordered = settingsPayload({ effective: { gui: { commands: true, quotaPill: "auto" } }, updatedAt: NOW + 9_000 });
    harness.emit("rpc.agy-client.settings_changed", base);
    harness.emit("rpc.agy-client.settings_changed", reordered);
    expect(quotaCalls).toBe(1);
  });

  test("plugin.toml documents Code Mode scripts with OpenCode tools", () => {
    const toml = readFileSync(path.join(runeDir, "plugin.toml"), "utf8");
    expect(toml).toContain('description = "Allow Antigravity to run Code Mode scripts with OpenCode tools"');
  });

  test("session_reset clears an active cooldown and refreshes with background guards, while ToS latch skips refresh", async () => {
    let percent = 80;
    const harness = await bootQuotaHarness({ quota: () => ({ entries: [quotaEntry(undefined, undefined, percent)], text: "" }) });
    const pill = harness.composerPills[0];
    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    expect(quotaCalls()).toBe(1);

    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 45_000, message: "Antigravity cooldown active." });
    expect(pill.show({ sessionId: "s2" }).label).toContain("paused");
    percent = 41;
    harness.emit("rpc.agy-client.session_reset", { sessionID: "s2" });
    await flushMicrotasks();
    expect(quotaCalls()).toBe(2);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 41%");
    expect(harness.toasts.filter((t) => t.level === "error")).toHaveLength(0);

    emitState(harness, "tos_disabled");
    harness.emit("rpc.agy-client.session_reset", { sessionID: "s2" });
    await flushMicrotasks();
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY disabled");
    expect(quotaCalls()).toBe(2);
  });

  test("automatic unblock and reset refreshes use refreshQuota(false) guards (pill off, server not live) with zero error toasts", async () => {
    const offHarness = await bootQuotaHarness({
      settings: { effective: { gui: { quotaPill: "off" } } },
      quota: () => { throw { type: "rpc.quota", message: "Network down" }; },
    });
    const notLiveHarness = await bootQuotaHarness({
      isLive: false,
      quota: () => { throw { type: "rpc.quota", message: "Network down" }; },
    });

    for (const harness of [offHarness, notLiveHarness]) {
      const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
      expect(quotaCalls()).toBe(0);
      harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 45_000, message: "Antigravity cooldown active." });
      harness.emit("rpc.agy-client.state_changed", { kind: "none" });
      harness.emit("rpc.agy-client.session_reset", { sessionID: "s2" });
      await flushMicrotasks();
      expect(quotaCalls()).toBe(0);
      expect(harness.toasts.filter((t) => t.level === "error")).toHaveLength(0);
      harness.dispose();
    }
  });

  test("off -> auto and off -> always toggle refreshes stale quota and skips fresh quota", async () => {
    const harness = await bootQuotaHarness({ settings: { effective: { gui: { quotaPill: "off" } } }, quota: { entries: [quotaEntry(undefined, undefined, 70)], text: "" }, routeSession: "s1" });
    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    expect(quotaCalls()).toBe(0);
    const pill = harness.composerPills[0];

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "auto" } } }));
    await flushMicrotasks();
    expect(quotaCalls()).toBe(1);
    expect(pill.show({ sessionId: "s1" })?.label).toBe("AGY 70%");

    // Switching off and back on within 60s reuses fresh quota without another RPC.
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }));
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "always" } } }));
    await flushMicrotasks();
    expect(quotaCalls()).toBe(1);

    // Once stale, off -> auto refreshes again.
    harness.setNow(NOW + 61_000);
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }));
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "auto" } } }));
    await flushMicrotasks();
    expect(quotaCalls()).toBe(2);
  });

  test("cross-session pill binding rebinds fresh quota on Agy-to-Agy RoutedChanged and quota_updated prefers active Agy session", async () => {
    const harness = createHarness({ serverKey: "server-a" });
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 77 }], text: "" }),
    );
    const s1 = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    const s2 = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    const s3 = { id: "s3", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.routed = s1;
    for (const s of [s1, s2, s3]) harness.sessions.byId.set(s.id, s);
    await boot(harness);
    const pill = harness.composerPills[0];
    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    expect(pill.show({ sessionId: "s1" })?.label).toBe("AGY 77%");
    expect(pill.show({ sessionId: "s2" })?.label).toBe("AGY");

    harness.sessions.routed = s2;
    harness.setNow(NOW + 10_000);
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(quotaCalls()).toBe(1);
    expect(pill.show({ sessionId: "s2" })?.label).toBe("AGY 77%");
    expect(harness.storeMemory("agy-quota-state-v1").quotaSessionId).toBe("s2");

    // Route moved to s3 without RoutedChanged yet: pushed quota binds to the active Agy session, not stale state.quotaSessionId (s2).
    harness.sessions.routed = s3;
    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry(undefined, undefined, 64)], updatedAt: NOW + 20_000 });
    expect(pill.show({ sessionId: "s3" })?.label).toBe("AGY 64%");
    expect(harness.storeMemory("agy-quota-state-v1").quotaSessionId).toBe("s3");
  });

  test("serverMatches gates block, alert, and hasError in pill capsule and popover menu", async () => {
    let quotaShouldFail = false;
    const harness = await bootQuotaHarness({
      serverKey: "server-a",
      routeSession: "s1",
      quota: () => { if (quotaShouldFail) throw { type: "rpc.quota", message: "Quota request failed." }; return { entries: [quotaEntry(undefined, undefined, 80)], text: "" }; },
    });
    const pill = harness.composerPills[0];
    const hasAlertRow = () => collectNodes(pill.renderMenu(harness.view, { sessionId: "s1" })).some((n) => n.props?.key === "agy-pill-row-alert");

    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 45_000, message: "Antigravity cooldown active." });
    expect(pill.show({ sessionId: "s1" })?.label).toContain("paused");
    expect(hasAlertRow()).toBe(true);
    harness.setServerKeyWithoutChanged("server-b");
    expect(pill.show({ sessionId: "s1" })?.label).toBe("AGY");
    expect(hasAlertRow()).toBe(false);

    // Non-block alert (hasError/alert) from a failed manual quota fetch is also gated by serverMatches.
    harness.switchServer("server-a");
    await flushMicrotasks();
    quotaShouldFail = true;
    findByKey(pill.renderMenu(harness.view, { sessionId: "s1" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    expect(hasAlertRow()).toBe(true);
    harness.setServerKeyWithoutChanged("server-b");
    expect(hasAlertRow()).toBe(false);
  });

  test("Sessions.Changed provider switch refreshes quota only when quota is missing or stale (60s guard)", async () => {
    const nonAgy = { id: "s1", providerId: "opencode", modelId: "gpt-5", directory: "C:\\ws" };
    const agy = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    const harness = await bootQuotaHarness({ routeSession: { id: "s1", providerId: "opencode", modelId: "gpt-5" } });
    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    expect(quotaCalls()).toBe(0);

    harness.sessions.routed = agy;
    harness.sessions.byId.set("s1", agy);
    harness.emitSessionChanged(agy);
    await flushMicrotasks();
    expect(quotaCalls()).toBe(1);

    harness.sessions.routed = nonAgy;
    harness.sessions.byId.set("s1", nonAgy);
    harness.emitSessionChanged(nonAgy);
    harness.setNow(NOW + 30_000);
    harness.sessions.routed = agy;
    harness.sessions.byId.set("s1", agy);
    harness.emitSessionChanged(agy);
    await flushMicrotasks();
    expect(quotaCalls()).toBe(1);

    harness.sessions.routed = nonAgy;
    harness.sessions.byId.set("s1", nonAgy);
    harness.emitSessionChanged(nonAgy);
    harness.setNow(NOW + 60_000);
    harness.sessions.routed = agy;
    harness.sessions.byId.set("s1", agy);
    harness.emitSessionChanged(agy);
    await flushMicrotasks();
    expect(quotaCalls()).toBe(2);
  });

  test("quota_updated keeps flight dedup until RPC settles and identical pushes skip redundant quota signals and memory writes", async () => {
    const pending: Array<(value: any) => void> = [];
    const harness = createHarness({ hostServices: true, serverKey: "server-a" });
    harness.rpcHandlers.set("quota", () => new Promise((resolve) => pending.push(resolve)));
    routeSession(harness, "s1");
    await boot(harness);
    expect(pending).toHaveLength(1);
    const pill = harness.composerPills[0];

    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 50 }],
      updatedAt: NOW + 1_000,
    });
    expect(pill.show({ sessionId: "s1" })?.label).toBe("AGY 50%");

    // In-flight RPC is still tracked for dedup even after quota_updated: manual refresh coalesces instead of starting RPC #2.
    findByKey(pill.renderMenu(harness.view, { sessionId: "s1" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    expect(pending).toHaveLength(1);
    expect(harness.rpcCalls.filter((c) => c.method === "quota")).toHaveLength(1);

    pending[0]!(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 50 }], text: "" }));
    await flushMicrotasks();
    expect(pending).toHaveLength(1);

    // Once settled, flight reference is cleared and a new refresh can start a new RPC.
    harness.setNow(NOW + 65_000);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(pending).toHaveLength(2);
    pending[1]!(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 50 }], text: "" }));
    await flushMicrotasks();
  });

  test("identical quota_updated pushes skip redundant quota signals, memory writes, and badge publishes", async () => {
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", quota: { entries: [quotaEntry(undefined, undefined, 50)], text: "" }, routeSession: "s1" });

    const firesBefore = harness.signalFires();
    const memSetsBefore = harness.storeMemorySets("agy-quota-state-v1");
    const badgeCallsBefore = harness.modelBadgesCalls.length;
    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry(undefined, undefined, 50)], updatedAt: NOW + 2_000 });
    expect(harness.signalFires()).toBe(firesBefore);
    expect(harness.storeMemorySets("agy-quota-state-v1")).toBe(memSetsBefore);
    expect(harness.modelBadgesCalls.length).toBe(badgeCallsBefore);
  });

  test("runQuota skips opening its dialog when state_changed superseded quotaSeq while the RPC was in flight", async () => {
    const pending: Array<(value: any) => void> = [];
    let quotaCalls = 0;
    const harness = await bootQuotaHarness({
      routeSession: "s1",
      quota: () => {
        quotaCalls += 1;
        if (quotaCalls === 1) return { entries: [quotaEntry(undefined, undefined, 80)], text: "" };
        return new Promise((resolve) => pending.push(resolve));
      },
    });
    expect(harness.composerPills[0].show({ sessionId: "s1" }).label).toBe("AGY 80%");

    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(pending).toHaveLength(1);

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    pending[0]!({ entries: [quotaEntry(undefined, undefined, 33)], text: "stale dialog text" });
    await flushMicrotasks();
    expect(harness.dialogOpens.filter((d) => d.id === "quota")).toHaveLength(0);
    expect(harness.composerPills[0].show({ sessionId: "s1" }).label).toBe("AGY 80%");
  });

  test("settings Memo keys are scoped to consumed slices and bridge fields memoize per editor", async () => {
    const harness = await bootWithSettings();
    const page = harness.settingsPages[0];
    const keys = [
      "agy-settings-notice",
      "agy-settings-desktop-tui-section",
      "agy-settings-updates-section",
      "agy-settings-bridges-section",
      "agy-settings-code-mode-section",
      "agy-settings-forward-section",
      "agy-settings-quota-bridge-section",
      "agy-quota-bridge-port-row",
      "agy-quota-bridge-token-row",
    ];
    const versions = () => {
      page.render(harness.view);
      return Object.fromEntries(keys.map((k) => [k, harness.memoCalls.filter((c) => c.key === k).at(-1)?.version]));
    };
    const before = versions();

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "always" } } }));
    const afterToggle = versions();
    expect(afterToggle["agy-settings-desktop-tui-section"]).not.toBe(before["agy-settings-desktop-tui-section"]);
    for (const key of keys.filter((k) => k !== "agy-settings-desktop-tui-section")) {
      expect(afterToggle[key]).toBe(before[key]);
    }

    findByKey(page.render(harness.view), "agy-quota-bridge-port-field").props.editor.SetText("70000");
    const afterPortEdit = versions();
    expect(afterPortEdit["agy-quota-bridge-port-row"]).not.toBe(before["agy-quota-bridge-port-row"]);
    expect(afterPortEdit["agy-quota-bridge-token-row"]).toBe(before["agy-quota-bridge-token-row"]);

    findByKey(page.render(harness.view), "agy-quota-bridge-token-field").props.editor.SetText("short");
    const afterTokenEdit = versions();
    expect(afterTokenEdit["agy-quota-bridge-token-row"]).not.toBe(afterPortEdit["agy-quota-bridge-token-row"]);
    expect(afterTokenEdit["agy-quota-bridge-port-row"]).toBe(afterPortEdit["agy-quota-bridge-port-row"]);

    // Manual settings reload with an existing snapshot skips the loading=true settings fire and dedupes identical content.
    const firesBeforeReload = harness.signalFires();
    findByKey(page.renderActions(harness.view), "agy-settings-refresh").props.onPress();
    await flushMicrotasks();
    expect(harness.signalFires() - firesBeforeReload).toBe(1);
  });

  test("registers client palette commands without slash metadata and runs settings command safely", async () => {
    const harness = await bootWithSettings();
    const byId = new Map(harness.commands.map((c) => [c.id, c]));
    for (const command of harness.commands) {
      expect(command).not.toHaveProperty("slash");
    }
    expect(byId.get("settings")).toBeDefined();
    expect(() => byId.get("settings")?.run()).not.toThrow();
  });

  test("AddComposerPill.show caches capsule on unchanged ticks and invalidates on quota, model, and cooldown changes", async () => {
    const entries = [quotaEntry(undefined, undefined, 80), quotaEntry("claude-sonnet-4", "Claude Sonnet 4", 35)];
    const harness = await bootQuotaHarness({ quota: { entries, text: "80%" }, routeSession: "s1" });
    const pillComp = harness.composerPills[0];
    const first = pillComp.show({ sessionId: "s1" });
    const second = pillComp.show({ sessionId: "s1" });
    expect(first).toEqual({ label: "AGY 80%", icon: "antigravity", title: "Antigravity" });
    expect(second).toBe(first);

    const updatedEntries = [quotaEntry(undefined, undefined, 60), quotaEntry("claude-sonnet-4", "Claude Sonnet 4", 35)];
    harness.emit("rpc.agy-client.quota_updated", { entries: updatedEntries, text: "60%", updatedAt: NOW + 1_000 });
    const afterQuota = pillComp.show({ sessionId: "s1" });
    expect(afterQuota).not.toBe(first);
    expect(afterQuota.label).toBe("AGY 60%");
    expect(pillComp.show({ sessionId: "s1" })).toBe(afterQuota);

    harness.sessions.routed = { ...harness.sessions.routed, modelId: "claude-sonnet-4" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    harness.emitSessionChanged(harness.sessions.routed);
    const afterModel = pillComp.show({ sessionId: "s1" });
    expect(afterModel).not.toBe(afterQuota);
    expect(afterModel.label).toBe("AGY 35%");
    expect(pillComp.show({ sessionId: "s1" })).toBe(afterModel);

    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 30_000, message: "Cooldown active." });
    const paused = pillComp.show({ sessionId: "s1" });
    expect(paused).not.toBe(afterModel);
    expect(paused.label).toBe("AGY paused · 30s");
    expect(pillComp.show({ sessionId: "s1" })).toBe(paused);

    harness.setNow(NOW + 30_000);
    const expired = pillComp.show({ sessionId: "s1" });
    expect(expired).not.toBe(paused);
    expect(expired.label).toBe("AGY 35%");
  });

  test("model picker cooldown badges update across second and minute buckets", async () => {
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", quota: { entries: [quotaEntry(undefined, undefined, 80)], text: "" }, routeSession: "s1" });

    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 125_000, message: "Cooldown active." });
    expect(harness.modelBadgesCalls.at(-1)?.[0]?.label).toBe("paused · 3m");

    harness.setNow(NOW + 65_000);
    harness.emitPickerChanged("model");
    expect(harness.modelBadgesCalls.at(-1)?.[0]?.label).toBe("paused · 1m");

    harness.setNow(NOW + 66_000);
    harness.emitPickerChanged("model");
    expect(harness.modelBadgesCalls.at(-1)?.[0]?.label).toBe("paused · 59s");

    harness.setNow(NOW + 67_000);
    harness.emitPickerChanged("model");
    expect(harness.modelBadgesCalls.at(-1)?.[0]?.label).toBe("paused · 58s");
  });

  test("pillCache keeps per-session entries warm across sessions and invalidates on minute rollover", async () => {
    const resetIso = new Date(NOW + 10 * 60_000).toISOString();
    const entries = [quotaEntry(undefined, undefined, 80, { resetTimeIso: resetIso })];
    const s1 = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    const s2 = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", quota: { entries, text: "" }, routeSession: s1 });
    harness.sessions.byId.set("s2", s2);

    const pill = harness.composerPills[0];
    const s1First = pill.show({ sessionId: "s1" });
    const s2First = pill.show({ sessionId: "s2" });
    expect(pill.show({ sessionId: "s1" })).toBe(s1First);
    expect(pill.show({ sessionId: "s2" })).toBe(s2First);

    const beforeRolloverMenu = harness.memoCalls.filter((c) => c.key === "agy-quota-pill-menu-s1").at(-1)?.version;
    pill.renderMenu(harness.view, { sessionId: "s1" });
    const v0 = harness.memoCalls.filter((c) => c.key === "agy-quota-pill-menu-s1").at(-1)?.version;
    expect(v0).not.toBe(beforeRolloverMenu);

    harness.setNow(NOW + 60_000);
    const s1NextMinute = pill.show({ sessionId: "s1" });
    expect(s1NextMinute).not.toBe(s1First);
    expect(s1NextMinute.label).toBe("AGY 80% · 9m");

    pill.renderMenu(harness.view, { sessionId: "s1" });
    const v1 = harness.memoCalls.filter((c) => c.key === "agy-quota-pill-menu-s1").at(-1)?.version;
    expect(v1).not.toBe(v0);
  });

  test("getPillFormatters retries when I18n initializes after an early menu render", async () => {
    const session = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    const noopConn = () => ({ Connect: () => ({ Disconnect() {} }) });
    const makeSig = () => {
      let version = 0;
      return { Version: () => version, Fire: () => { version += 1; } };
    };
    const composerPills: any[] = [];
    let i18nService: any = undefined;
    let disposeFn: (() => void) | undefined;
    const services: Record<string, any> = {
      Sessions: { Routed: () => session, Get: (id: string) => (id === "s1" ? session : undefined), RoutedChanged: noopConn(), Changed: noopConn() },
      Server: {
        IsLive: () => true,
        Connected: noopConn(),
        OnEvent: () => noopConn(),
        RpcAsync: async (_rpcId: string, method: string) =>
          method === "getSettings"
            ? rpcOutput(settingsPayload())
            : rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 75 }], text: "" }),
      },
      Store: {
        Value: (_k: string, initial: any) => { let v = initial; return { Get: () => v, Set: (n: any) => { v = n; } }; },
        Memory: (_k: string, initial: any) => { let v = initial; return { Get: () => v, Set: (n: any) => { v = n; } }; },
      },
      System: { Now: () => NOW, UtcOffset: () => 0, CopyText: () => {} },
      Popover: { Close: () => {} },
    };
    const ctx = {
      GetService: (name: string) => services[name],
      services: { get I18n() { return i18nService; } },
      CreateSignal: makeSig,
      CreateEditor: (init: string) => { let t = init; return { Text: () => t, SetText: (n: string) => { t = n; }, Version: () => 0, Focused: () => false }; },
      AddSettingsPage: () => {},
      AddComposerPill: (p: any) => { composerPills.push(p); },
      AddCommand: () => {},
      AddDialog: () => {},
      Disposing: { Connect: (fn: () => void) => { disposeFn = fn; return { Disconnect() {} }; } },
    };
    const node = (type: string, props: any, children: any[] = []) => ({ type, props, children });
    const fakeUi = {
      col: (props: any, children: any[] = []) => node("col", props, children),
      row: (props: any, children: any[] = []) => node("row", props, children),
      text: (text: string, props: any = {}) => node("text", { ...props, text }),
      icon: (name: string, props: any = {}) => node("icon", { ...props, name }),
      badge: (props: any) => node("badge", props),
      divider: (props: any) => node("divider", props),
      progressCircle: (props: any) => node("progressCircle", props),
    };
    const view = { dark: false, Memo: (_k: string, _v: string, fn: () => any) => fn() };
    const taskApi = { spawn: () => ({ cancel() {} }), delay: () => ({ cancel() {} }), wait: () => new Promise(() => {}) };
    const mod = { exports: {} as any };
    const fakeRequire = (spec: string) => {
      if (spec === "@opencode/plugin") return { defineWindow: (setup: (c: any) => void) => ({ setup }) };
      if (spec === "@opencode/ui") return fakeUi;
      if (spec === "./helpers.js") return helpers;
      throw new Error(`unexpected require(${spec})`);
    };
    new Function("require", "module", "exports", "task", readFileSync(path.join(runeDir, "init.js"), "utf8"))(fakeRequire, mod, mod.exports, taskApi);
    mod.exports.setup(ctx);
    try {
      await flushMicrotasks();
      const pill = composerPills[0];
      const earlyMenu = pill.renderMenu(view, { sessionId: "s1" });
      const earlyTop = collectNodes(findByKey(earlyMenu, "agy-pill-row-top-bucket-0")).filter((n) => n.type === "text");
      expect(earlyTop.map((n) => n.props.text)).toEqual(["Gemini 2.5 Pro", "75%"]);

      i18nService = {
        Locale: () => ({ id: "de" }),
        Date: (ms: number, style: string) => `LATE:${style}:${ms}`,
        Number: (value: number) => `LATEPCT:${value}`,
      };
      const lateMenu = pill.renderMenu(view, { sessionId: "s1" });
      const lateTop = collectNodes(findByKey(lateMenu, "agy-pill-row-top-bucket-0")).filter((n) => n.type === "text");
      expect(lateTop.map((n) => n.props.text)).toEqual(["Gemini 2.5 Pro", "LATEPCT:0.75"]);
    } finally {
      disposeFn?.();
    }
  });
});

describe("Rune runtime regressions", () => {
  test("loadSettings discards out-of-order and SSE-superseded responses on the same server", async () => {
    const pending: Array<(value: any) => void> = [];
    const harness = createHarness({ serverKey: "server-a" });
    harness.rpcHandlers.set("getSettings", () => new Promise((resolve) => pending.push(resolve)));
    await boot(harness);
    expect(pending).toHaveLength(1);

    findByKey(harness.settingsPages[0].renderActions(harness.view), "agy-settings-refresh").props.onPress();
    await flushMicrotasks();
    expect(pending).toHaveLength(2);

    pending[1]!(rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "always" } } })));
    await flushMicrotasks();
    pending[0]!(rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "off" } } })));
    await flushMicrotasks();
    expect(findByKey(harness.settingsPages[0].render(harness.view), "agy-gui-quota-pill-select").props.value).toBe("always");

    findByKey(harness.settingsPages[0].renderActions(harness.view), "agy-settings-refresh").props.onPress();
    await flushMicrotasks();
    expect(pending).toHaveLength(3);
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: "off" } } }));
    pending[2]!(rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "always" } } })));
    await flushMicrotasks();
    expect(findByKey(harness.settingsPages[0].render(harness.view), "agy-gui-quota-pill-select").props.value).toBe("off");
  });

  test("session_reset starts a new quota flight after an invalidated in-flight request", async () => {
    const pending: Array<(value: any) => void> = [];
    const harness = await bootQuotaHarness({ quota: () => new Promise((resolve) => pending.push(resolve)) });
    expect(pending).toHaveLength(1);

    harness.emit("rpc.agy-client.quota_updated", { entries: [quotaEntry(undefined, undefined, 64)], updatedAt: NOW + 1_000 });
    harness.emit("rpc.agy-client.session_reset", { sessionID: "s2" });
    await flushMicrotasks();
    expect(pending).toHaveLength(2);

    pending[0]!({ entries: [quotaEntry(undefined, undefined, 11)], text: "" });
    await flushMicrotasks();
    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).not.toBe("AGY 11%");
    pending[1]!({ entries: [quotaEntry(undefined, undefined, 41)], text: "" });
    await flushMicrotasks();
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 41%");
  });

  test("Sessions.Changed provider switch onto agy-client rebinds fresh quota and updates the pill", async () => {
    const agySession = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    const nonAgy = { id: "s2", providerId: "opencode", modelId: "gpt-5", directory: "C:\\ws" };
    const switched = { ...nonAgy, providerId: PROVIDER_ID, modelId: "gemini-2.5-pro" };
    const harness = await bootQuotaHarness({ serverKey: "server-a", quota: { entries: [quotaEntry()], text: "" }, routeSession: agySession });
    harness.sessions.byId.set("s2", nonAgy);
    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s1" }).label).toBe("AGY 82%");
    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    expect(quotaCalls()).toBe(1);

    harness.sessions.routed = nonAgy;
    harness.emitRoutedChanged();
    await flushMicrotasks();
    expect(pill.show({ sessionId: "s2" })).toBeNull();

    harness.sessions.routed = switched;
    harness.sessions.byId.set("s2", switched);
    harness.setNow(NOW + 10_000);
    const firesBefore = harness.signalFires();
    harness.emitSessionChanged(switched);
    expect(harness.signalFires()).toBeGreaterThan(firesBefore);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    expect(harness.storeMemory("agy-quota-state-v1").quotaSessionId).toBe("s2");
    expect(quotaCalls()).toBe(1);
  });

  test("switching servers clears unsaved quota bridge port and token drafts", async () => {
    const harness = createHarness({ serverKey: "server-a" });
    await boot(harness);
    const page = harness.settingsPages[0];
    const portEditor = findByKey(page.render(harness.view), "agy-quota-bridge-port-field").props.editor;
    const tokenEditor = findByKey(page.render(harness.view), "agy-quota-bridge-token-field").props.editor;
    portEditor.SetText("8080");
    tokenEditor.SetText("u".repeat(40));

    harness.switchServer("server-b");
    expect(portEditor.Text()).toBe("");
    expect(tokenEditor.Text()).toBe("");
    await flushMicrotasks();
    expect(portEditor.Text()).toBe("");
    expect(tokenEditor.Text()).toBe("");
  });

  test("reset all skips resetSettings when the server switches during confirmation", async () => {
    const harness = createHarness({ serverKey: "server-a" });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload({ overrides: { gui: { quotaPill: "off" } } })));
    harness.rpcHandlers.set("resetSettings", async () => rpcOutput(settingsPayload()));
    await boot(harness);

    const page = harness.settingsPages[0];
    findByKey(page.renderActions(harness.view), "agy-settings-reset-button").props.onPress();
    harness.switchServer("server-b");
    await flushMicrotasks();

    expect(harness.confirmCalls).toHaveLength(1);
    expect(harness.rpcCalls.some((call) => call.method === "resetSettings")).toBe(false);
  });

  test("disconnect clears quota loading state so the pill stops showing loading", async () => {
    const harness = createHarness();
    const pending: Array<(value: any) => void> = [];
    harness.rpcHandlers.set("quota", () => new Promise((resolve) => pending.push(resolve)));
    routeSession(harness, "s1");
    await boot(harness);
    expect(pending).toHaveLength(1);
    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s1" })?.label).toBe("AGY …");

    harness.setConnected(false);
    expect(pill.show({ sessionId: "s1" })?.label).toBe("AGY");
  });

  test("saveSettings clears saving state when the server changes mid-save", async () => {
    const harness = createHarness({ serverKey: "server-a" });
    const pending: Array<(value: any) => void> = [];
    harness.rpcHandlers.set("updateSettings", () => new Promise((resolve) => pending.push(resolve)));
    await boot(harness);
    const page = harness.settingsPages[0];
    findByKey(page.render(harness.view), "agy-gui-quota-pill-select").props.onChange({ value: "off" });
    await flushMicrotasks();
    expect(pending).toHaveLength(1);
    const refreshButton = () => findByKey(page.renderActions(harness.view), "agy-settings-refresh");
    expect(refreshButton().props.disabled).toBe(true);

    harness.setServerKeyWithoutChanged("server-b");
    pending[0]!(rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "off" } } })));
    await flushMicrotasks();
    expect(refreshButton().props.disabled).toBe(false);
  });

  test("model quota badges refresh reset countdowns across minute buckets", async () => {
    const resetIso = new Date(NOW + 10 * 60_000 + 30_000).toISOString();
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", routeSession: "s1", quota: { entries: [quotaEntry(undefined, undefined, 80, { resetTimeIso: resetIso })], text: "" } });
    expect(harness.modelBadgesCalls.at(-1)?.[0]?.label).toBe("80% · 10m");

    harness.setNow(NOW + 2 * 60_000);
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { tui: { commands: false } } }));
    expect(harness.modelBadgesCalls.at(-1)?.[0]?.label).toBe("80% · 8m");

    harness.setNow(NOW + 3 * 60_000);
    harness.emitPickerChanged("model");
    expect(harness.modelBadgesCalls.at(-1)?.[0]?.label).toBe("80% · 7m");
  });

  test("B37 stale settings load keeps newer loading state and inactive origin clears loading", async () => {
    const harness = createHarness();
    const pending: Array<(value: any) => void> = [];
    harness.rpcHandlers.set("getSettings", () => new Promise((resolve) => pending.push(resolve)));
    await boot(harness);
    expect(pending).toHaveLength(1);
    const page = harness.settingsPages[0];
    findByKey(page.renderActions(harness.view), "agy-settings-refresh").props.onPress();
    await flushMicrotasks();
    expect(pending).toHaveLength(2);
    pending[0]!(rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "off" } } })));
    await flushMicrotasks();
    expect(collectNodes(page.render(harness.view)).some((node) => node.props?.key === "agy-settings-loading")).toBe(true);
    pending[1]!(rpcOutput(settingsPayload()));
    await flushMicrotasks();
    expect(findByKey(page.render(harness.view), "agy-gui-quota-pill-select").props.value).toBe("auto");

    const inactive = createHarness({ hostServices: true, serverKey: "" });
    let inactiveCalls = 0;
    inactive.rpcHandlers.set("getSettings", () => { inactiveCalls += 1; return new Promise(() => {}); });
    await boot(inactive);
    expect(inactiveCalls).toBe(0);
    expect(collectNodes(inactive.settingsPages[0].render(inactive.view)).some((node) => node.props?.key === "agy-settings-loading")).toBe(false);

    const midFlight = createHarness({ hostServices: true, serverKey: "server-a" });
    const midPending: Array<(value: any) => void> = [];
    midFlight.rpcHandlers.set("getSettings", () => new Promise((resolve) => midPending.push(resolve)));
    midFlight.boot();
    await flushMicrotasks();
    expect(midPending).toHaveLength(1);
    midFlight.setServerKeyWithoutChanged("");
    midPending[0]!(rpcOutput(settingsPayload()));
    await flushMicrotasks();
    expect(collectNodes(midFlight.settingsPages[0].render(midFlight.view)).some((node) => node.props?.key === "agy-settings-loading")).toBe(false);
  });

  test("B37 stale save success neither overwrites newer snapshot nor clears newer saving state", async () => {
    const harness = createHarness({ serverKey: "server-a" });
    const pending: Array<(value: any) => void> = [];
    harness.rpcHandlers.set("updateSettings", () => new Promise((resolve) => pending.push(resolve)));
    await boot(harness);
    const page = harness.settingsPages[0];
    const select = () => findByKey(page.render(harness.view), "agy-gui-quota-pill-select");
    const refresh = () => findByKey(page.renderActions(harness.view), "agy-settings-refresh");
    select().props.onChange({ value: "off" });
    await flushMicrotasks();
    harness.switchServer("server-b");
    await flushMicrotasks();
    harness.switchServer("server-a");
    await flushMicrotasks();
    select().props.onChange({ value: "always" });
    await flushMicrotasks();
    expect(pending).toHaveLength(2);
    expect(refresh().props.disabled).toBe(true);
    pending[0]!(rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "off" } } })));
    await flushMicrotasks();
    expect(refresh().props.disabled).toBe(true);
    expect(select().props.value).toBe("auto");
    pending[1]!(rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "always" } } })));
    await flushMicrotasks();
    expect(refresh().props.disabled).toBe(false);
    expect(select().props.value).toBe("always");
  });

  test("B37 stale save failure neither overwrites newer state nor clears newer saving or error state", async () => {
    const harness = createHarness({ serverKey: "server-a" });
    const pending: Array<{ resolve: (value: any) => void; reject: (err: any) => void }> = [];
    harness.rpcHandlers.set("updateSettings", () => new Promise((resolve, reject) => pending.push({ resolve, reject })));
    await boot(harness);
    const page = harness.settingsPages[0];
    const select = () => findByKey(page.render(harness.view), "agy-gui-quota-pill-select");
    const refresh = () => findByKey(page.renderActions(harness.view), "agy-settings-refresh");
    const errorRow = () => collectNodes(page.render(harness.view)).find((node) => node.props?.key === "agy-notice-error");
    select().props.onChange({ value: "off" });
    await flushMicrotasks();
    harness.switchServer("server-b");
    await flushMicrotasks();
    harness.switchServer("server-a");
    await flushMicrotasks();
    select().props.onChange({ value: "always" });
    await flushMicrotasks();
    expect(pending).toHaveLength(2);
    pending[0]!.reject({ message: "stale save error" });
    await flushMicrotasks();
    expect(refresh().props.disabled).toBe(true);
    expect(errorRow()).toBeUndefined();
    pending[1]!.reject({ message: "newer save error" });
    await flushMicrotasks();
    expect(refresh().props.disabled).toBe(false);
    expect(errorRow()?.props.description).toBe("newer save error");
  });

  test("B37 reset all clears a prior settings error", async () => {
    const harness = await bootWithSettings({ overrides: { gui: { quotaPill: "off" } } });
    harness.rpcHandlers.set("updateSettings", async () => { throw { message: "Settings storage is unavailable." }; });
    harness.rpcHandlers.set("resetSettings", async () => rpcOutput(settingsPayload()));
    const page = harness.settingsPages[0];
    findByKey(page.render(harness.view), "agy-gui-quota-pill-select").props.onChange({ value: "always" });
    await flushMicrotasks();
    expect(findByKey(page.render(harness.view), "agy-notice-error").props.description).toBe("Settings storage is unavailable.");
    findByKey(page.renderActions(harness.view), "agy-settings-reset-button").props.onPress();
    await flushMicrotasks();
    expect(collectNodes(page.render(harness.view)).some((node) => node.props?.key === "agy-notice-error")).toBe(false);
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity", "Settings reset to defaults."] });
  });

  test("B38 runStatus block update invalidates in-flight quota fetch", async () => {
    const harness = createHarness();
    let quotaCalls = 0;
    const pendingQuota: Array<(value: any) => void> = [];
    const pendingStatus: Array<(value: any) => void> = [];
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      if (quotaCalls === 1) return Promise.resolve(rpcOutput({ entries: [quotaEntry()], text: "" }));
      return new Promise((resolve) => pendingQuota.push(resolve));
    });
    harness.rpcHandlers.set("status", () => new Promise((resolve) => pendingStatus.push(resolve)));
    routeSession(harness, "s2");
    await boot(harness);
    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(pendingQuota).toHaveLength(1);
    harness.commands.find((command) => command.id === "status").run();
    await flushMicrotasks();
    expect(pendingStatus).toHaveLength(1);
    pendingStatus[0]!(rpcOutput({ summary: "Blocked", markdown: "# Blocked", block: { kind: "cooldown", untilMs: NOW + 45_000, message: COOLDOWN_MESSAGE } }));
    await flushMicrotasks();
    pendingQuota[0]!(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 33 }], text: "stale" }));
    await flushMicrotasks();
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");
    expect(harness.storeMemory("agy-quota-state-v1").block).toMatchObject({ kind: "cooldown", untilMs: NOW + 45_000 });
    expect(harness.dialogOpens.filter((dialog) => dialog.id === "quota")).toHaveLength(0);
  });

  test("B38 cooldown arriving mid-wait re-arms the polling timer to the cooldown expiry without accumulating waits", async () => {
    const harness = await bootQuotaHarness({ hostServices: true, serverKey: "server-a", routeSession: "s1" });
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([300]);
    const initialTimer = activePollDelays(harness)[0]!;
    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 65_000, message: COOLDOWN_MESSAGE }, "server-a");
    await flushMicrotasks();
    expect(initialTimer.cancelled).toBe(true);
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([66]);
    expect(pollDelays(harness)).toHaveLength(2);
    harness.emit("rpc.agy-client.state_changed", { kind: "cooldown", untilMs: NOW + 70_000, message: COOLDOWN_MESSAGE }, "server-a");
    await flushMicrotasks();
    expect(activePollDelays(harness).map((handle) => handle.seconds)).toEqual([71]);
    expect(pollDelays(harness).filter((handle) => !handle.cancelled && !handle.fired)).toHaveLength(1);
    expect(pollDelays(harness)).toHaveLength(3);
    harness.dispose();
  });

  test("B38 cleanup swallows throwing retry and auto-update cancel handles", async () => {
    const { harness, setTransient } = await bootTransientRetryHarness();
    const retryStart = harness.taskHandles.length;
    setTransient(true);
    harness.setConnected(false);
    harness.setConnected(true);
    await flushMicrotasks();
    const retries = (harness.taskHandles as any[]).slice(retryStart);
    expect(retries).toHaveLength(2);
    const autoUpdate = (harness.taskHandles as any[]).find((handle) => handle.kind === "delay" && handle.seconds === 1.5 && !retries.includes(handle));
    expect(autoUpdate).toBeDefined();
    const throwingCancel = (handle: any) => {
      const cancel = handle.cancel.bind(handle);
      handle.cancel = () => { cancel(); throw new Error("cancel failed"); };
    };
    retries.forEach(throwingCancel);
    throwingCancel(autoUpdate);
    expect(() => harness.dispose()).not.toThrow();
    expect(retries.every((handle) => handle.cancelled)).toBe(true);
    expect(autoUpdate.cancelled).toBe(true);
    expect(harness.taskHandles.find((handle) => handle.kind === "spawn")?.cancelled).toBe(true);
    expect(harness.listenerCounts().total).toBe(0);
  });

  test("manual refresh suppresses duplicate session_reset toast within 2 seconds", async () => {
    const harness = await bootQuotaHarness({ routeSession: "s2" });
    await harness.commands.find((command) => command.id === "refresh").run();
    await flushMicrotasks();
    const afterManual = harness.toasts.length;
    expect(harness.toasts.at(-1)).toMatchObject({ level: "success", args: ["Antigravity session refreshed", expect.any(String)] });
    harness.emit("rpc.agy-client.session_reset", { sessionID: "s2" });
    await flushMicrotasks();
    expect(harness.toasts).toHaveLength(afterManual);
  });

  test("non-Error clipboard failure uses fallback message with Copy failed title", () => {
    const toasts: Array<{ level: string; args: unknown[] }> = [];
    const dialogs: Array<{ id: string; render: (view: any, props: any) => any }> = [];
    const noopConn = () => ({ Connect: () => ({ Disconnect() {} }) });
    const makeSig = () => ({ Version: () => 0, Fire: () => {} });
    const services: Record<string, any> = {
      Sessions: { Routed: () => undefined, Get: () => undefined, RoutedChanged: noopConn(), Changed: noopConn() },
      Server: { IsLive: () => true, Connected: noopConn(), OnEvent: () => noopConn(), RpcAsync: async () => rpcOutput(settingsPayload()) },
      Store: {
        Value: (_k: string, initial: any) => { let v = initial; return { Get: () => v, Set: (n: any) => { v = n; } }; },
        Memory: (_k: string, initial: any) => { let v = initial; return { Get: () => v, Set: (n: any) => { v = n; } }; },
      },
      System: { Now: () => NOW, UtcOffset: () => 0, CopyText: () => { throw "denied"; } },
      Popover: { Close: () => {} },
    };
    const ctx = {
      GetService: (name: string) => services[name],
      services: {
        Toast: {
          Info: (...args: unknown[]) => { toasts.push({ level: "info", args }); },
          Error: (...args: unknown[]) => { toasts.push({ level: "error", args }); },
          Success: (...args: unknown[]) => { toasts.push({ level: "success", args }); },
          Show: () => ({ Dismiss() {} }),
        },
        Dialog: { Open: () => {}, Close: () => {}, ConfirmAsync: async () => false },
      },
      CreateSignal: makeSig,
      CreateEditor: (init: string) => { let t = init; return { Text: () => t, SetText: (n: string) => { t = n; }, Version: () => 0, Focused: () => false }; },
      AddSettingsPage: () => {},
      AddComposerPill: () => {},
      AddCommand: () => {},
      AddDialog: (spec: any) => { dialogs.push(spec); },
      Disposing: noopConn(),
    };
    const node = (type: string, props: Record<string, unknown>, children: unknown[] = []) => ({ type, props, children });
    const fakeUi = {
      col: (props: Record<string, unknown>, children: unknown[] = []) => node("col", props, children),
      row: (props: Record<string, unknown>, children: unknown[] = []) => node("row", props, children),
      dialogHeader: (props: Record<string, unknown>) => node("dialogHeader", props),
      markdown: (props: Record<string, unknown>) => node("markdown", props),
      button: (props: Record<string, unknown>) => node("button", props),
    };
    const taskApi = { delay: () => ({ cancel() {} }), spawn: () => ({ cancel() {} }), wait: () => new Promise(() => {}) };
    const mod: { exports: { setup?: (c: unknown) => void } } = { exports: {} };
    const fakeRequire = (spec: string) => {
      if (spec === "@opencode/plugin") return { defineWindow: (setup: (c: unknown) => void) => ({ setup }) };
      if (spec === "@opencode/ui") return fakeUi;
      if (spec === "./helpers.js") return helpers;
      throw new Error(`unexpected require(${spec})`);
    };
    new Function("require", "module", "exports", "task", readFileSync(path.join(runeDir, "init.js"), "utf8"))(fakeRequire, mod, mod.exports, taskApi);
    mod.exports.setup!(ctx);
    const statusTree = dialogs[0]!.render({}, { data: { markdown: "# Status" } });
    findByKey(statusTree, "agy-status-dialog-copy").props.onPress();
    expect(toasts.at(-1)).toEqual({ level: "error", args: ["Copy failed", "Could not copy text to the clipboard."] });
  });

  test("buildComposerPillView shows Update failed on non-block error and keeps Updated clock during cooldown", () => {
    const actions = { showStatus: () => {}, showVerboseStatus: () => {}, showQuota: () => {}, refreshSession: () => {} };
    const base = { providerID: PROVIDER_ID, modelID: "gemini-2.5-pro", entries: [quotaEntry()], loading: false, nowMs: NOW, utcOffset: () => 0, quotaUpdatedAt: NOW, actions };
    const failed = helpers.buildComposerPillView({ ...base, hasError: true, alert: "RPC timeout" });
    expect(failed.rows.find((row: { id: string }) => row.id === "quota")).toMatchObject({ detail: "Update failed", tone: "danger" });
    const paused = helpers.buildComposerPillView({ ...base, hasError: true, block: { kind: "cooldown", untilMs: NOW + 60_000, message: "Cooldown active." }, alert: "Cooldown active." });
    expect(paused.rows.find((row: { id: string }) => row.id === "quota")).toMatchObject({ detail: "Updated 22:13", color: "text-weaker" });
  });
});
