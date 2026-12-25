import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..");
const runeDir = path.join(repoRoot, "src", "rune");
const runeInitPath = path.join(runeDir, "init.js");

const runeRequire = createRequire(import.meta.url);
const helpers = runeRequire("../src/rune/helpers.js") as Record<string, any>;

const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
  version: string;
  files: string[];
  exports: Record<string, string>;
};

const NOW = 1_700_000_000_000;
const PROVIDER_ID = "agy-client";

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

function effectiveSettings(patch: Record<string, any> = {}) {
  return {
    tui: { quotaIndicator: "auto", sidebar: true, commands: true, ...(patch.tui ?? {}) },
    gui: { quotaPill: "auto", commands: true, ...(patch.gui ?? {}) },
    updates: { autoCheck: true, ...(patch.updates ?? {}) },
    codeMode: { enabled: true, mcpAllow: [], mcpDeny: [], ...(patch.codeMode ?? {}) },
    skills: patch.skills ?? true,
    worktrees: patch.worktrees ?? true,
    quotaBridge: { enabled: true, port: 0, ...(patch.quotaBridge ?? {}) },
    authMethod: patch.authMethod ?? "",
    mcpForward: { enabled: false, allow: [], deny: [], ...(patch.mcpForward ?? {}) },
  };
}

function settingsPayload(options: Record<string, any> = {}) {
  const payload: Record<string, any> = {
    effective: effectiveSettings(options.effective),
    overrides: options.overrides ?? {},
    quotaBridgeToken: options.quotaBridgeToken ?? { configured: false, source: "none", readOnly: false },
    quotaBridgePort: options.quotaBridgePort ?? { port: 0, source: "default", readOnly: false },
    availableMcpServers: options.availableMcpServers ?? [],
    updatedAt: options.updatedAt ?? NOW,
  };
  if (options.legacyOptionsNotice !== undefined) payload.legacyOptionsNotice = options.legacyOptionsNotice;
  if (options.duplicateConnectionsNotice !== undefined) payload.duplicateConnectionsNotice = options.duplicateConnectionsNotice;
  if (options.requiresRefresh !== undefined) payload.requiresRefresh = options.requiresRefresh;
  if (options.changedKeys !== undefined) payload.changedKeys = options.changedKeys;
  return payload;
}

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
      codeMode: { enabled: false, mcpAllow: [" a ", "a", "b"], mcpDeny: ["c"] },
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
      { name: "ghost", enabled: false, available: false, eligible: false, description: "Not in OpenCode MCP settings" },
    ]);
    expect(helpers.toggleMcpServerAccess(["a", "b"], ["c"], "b", false, "codeMode")).toEqual({ allow: ["a"], deny: ["c", "b"] });
    expect(helpers.toggleMcpServerAccess(["a"], ["c"], "b", true, "codeMode")).toEqual({ allow: ["a", "b"], deny: ["c"] });
    expect(helpers.toggleMcpServerAccess([], ["c"], "b", true, "codeMode")).toEqual({ allow: [], deny: ["c"] });
    expect(helpers.toggleMcpServerAccess([], [], "b", true, "mcpForward")).toEqual({ allow: ["b"], deny: [] });
    expect(helpers.toggleMcpServerAccess(["b"], [], "b", false, "mcpForward")).toEqual({ allow: [], deny: [] });
    expect(helpers.removeMcpServerFromLists(["a", "b"], ["b", "c"], "b")).toEqual({ allow: ["a"], deny: ["c"] });
    expect(helpers.describeAgyControlValue(helpers.AGY_SETTINGS_CONTROL_ROWS.find((row: any) => row.rowId === "gui.quotaPill"), snapshot.effective)).toBe(
      "Hide the quota pill.",
    );
    const token = "k".repeat(32);
    expect(helpers.validateQuotaBridgeToken(token)).toEqual({ ok: true, token });
    expect(helpers.validateQuotaBridgeToken("short")).toEqual({ ok: false, message: "Quota bridge token must be at least 32 characters." });
    expect(helpers.validateQuotaBridgeToken(" " + token).message).toBe("Remove spaces at the start or end of the token.");
    expect(helpers.validateQuotaBridgePortInput("")).toEqual({ ok: true, port: null });
    expect(helpers.validateQuotaBridgePortInput("70000")).toEqual({ ok: false, message: "Enter a whole number from 1 to 65535, or leave empty for automatic." });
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
        icon: "status",
        detail: "82%",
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
        icon: "status",
        detail: "5%",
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
      detail: "updated",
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
      detail: "refreshing…",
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
      detail: "refreshing…",
      keepOpen: true,
      kind: "action",
      run: actions.showQuota,
    });

    const updatedRefreshed = helpers.buildComposerPillView({ ...base, utcOffset: () => 0, quotaUpdatedAt: NOW, quotaRefreshed: true });
    expect(updatedRefreshed.rows.find((row: any) => row.id === "quota")).toEqual({
      id: "quota",
      label: "Refresh quota",
      icon: "refresh",
      detail: "updated",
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
    expect(formattedBucket.detail).toBe("pct-82 · 2d0h");
    expect(formattedBucket.resetBrief).toBe(`DATE:monthDayTime:${resetMs}`);
    expect(formatted.rows.find((row: any) => row.id === "quota").detail).toBe(`Updated DATE:time:${NOW}`);
    expect(dateCalls).toContainEqual([NOW, "time"]);
    expect(dateCalls).toContainEqual([resetMs, "monthDayTime"]);

    const fallback = helpers.buildComposerPillView(base);
    const fallbackBucket = fallback.rows.find((row: any) => row.id === "bucket-0");
    expect("percentText" in fallbackBucket).toBe(false);
    expect(fallbackBucket.detail).toBe("82% · 2d0h");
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

function makeNode(type: string, props: Record<string, any>, children: any[] = []) {
  return { type, props, children };
}

function collectNodes(node: any): any[] {
  if (node === undefined || node === null || typeof node !== "object") return [];
  const out = [node];
  for (const child of node.children ?? []) out.push(...collectNodes(child));
  return out;
}

function findByKey(tree: any, key: string) {
  const node = collectNodes(tree).find((candidate) => candidate.props && candidate.props.key === key);
  if (!node) throw new Error(`node with key ${JSON.stringify(key)} not found`);
  return node;
}

function rpcOutput(output: unknown) {
  return { ok: true, json: { output } };
}

async function flushMicrotasks(times = 50) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function createRuneHarness(
  options: {
    confirmResult?: boolean;
    pluginList?: any[];
    pluginListResult?: { ok: boolean; status?: number; json?: any; text?: string; error?: string };
    checkedPluginList?: any[];
    copyThrows?: boolean;
    updateResult?: boolean;
    serverKey?: string;
    hostServices?: boolean;
    models?: any[];
    isLive?: boolean;
    i18nDate?: (ms: number, style: string) => string;
    i18nNumber?: (value: number, format?: any) => string;
    localeId?: string;
    themeId?: string;
    themeDark?: boolean;
  } = {},
) {
  const confirmResult = options.confirmResult !== false;
  const rpcCalls: { rpcId: string; method: string; input: any; options: any }[] = [];
  const rpcHandlers = new Map<string, (input: any, options: any) => Promise<any>>();
  const toasts: { level: string; args: any[] }[] = [];
  const toastShows: { spec: any; dismissed: boolean; Dismiss(): void; Update(next: any): void }[] = [];
  const dialogOpens: { id: string; data: any }[] = [];
  const confirmCalls: any[] = [];
  const copied: string[] = [];
  const eventHandlers = new Map<string, (event: any) => void>();
  const disconnected: string[] = [];
  const settingsPages: any[] = [];
  const composerPills: any[] = [];
  const titlebarItems: any[] = [];
  const titlebarContributions: { refreshCount: number; Refresh(): void }[] = [];
  const popoverCloses: string[] = [];
  const commands: any[] = [];
  const dialogs: any[] = [];
  const signals: { fireCount: number; versionReads: number }[] = [];
  const taskHandles: { cancelled: boolean; cancel: () => void }[] = [];
  const taskWaits: number[] = [];
  const storeApis = new Map<string, { Get(): any; Set(next: any): void }>();
  const storeMemories = new Map<string, { Get(): any; Set(next: any): void }>();
  const storeMemorySetCounts = new Map<string, number>();
  const hostDisconnects: Array<() => void> = [];
  const requestCalls: { method: string; path: string; body: any; options: any }[] = [];
  const memoCalls: { key: string; version: string }[] = [];
  const sessions: { routed: any; byId: Map<string, any> } = { routed: undefined, byId: new Map() };
  const serverState: { current: string; changedHandler: (() => void) | undefined } = {
    current: options.serverKey ?? "",
    changedHandler: undefined,
  };
  let disposingHandler: (() => void) | undefined;
  let connectedHandler: ((connected: boolean) => void) | undefined;
  let sessionChangedHandler: ((updated: any) => void) | undefined;
  const modelBadgesCalls: any[][] = [];
  const notifications: any[] = [];
  const i18nDateCalls: { ms: number; style: string }[] = [];
  const i18nNumberCalls: { value: number; format: any }[] = [];
  const waitResolvers: Array<() => void> = [];
  let serverLive = options.isLive !== false;
  let nowMs = NOW;
  let modelList: any[] = options.models ?? [
    { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", free: false, paid: false },
    { providerId: "opencode", modelId: "gpt-5", name: "GPT-5", free: false, paid: false },
  ];
  let modelListCalls = 0;
  let modelsChangedHandler: (() => void) | undefined;
  let visibilityHandler: ((visible: boolean) => void) | undefined;
  let composerPickerHandler: ((kind: string) => void) | undefined;
  let localeId = options.localeId ?? "en";
  let themeId = options.themeId ?? "default";
  let themeDark = options.themeDark === true;

  function createSignal() {
    const signal = {
      fireCount: 0,
      versionReads: 0,
      Fire() {
        signal.fireCount += 1;
      },
      Version() {
        signal.versionReads += 1;
        return signal.fireCount;
      },
    };
    signals.push(signal);
    return signal;
  }

  function createEditor(initial: string) {
    let text = initial;
    let version = 0;
    return {
      SetText(next: string) {
        text = next;
        version += 1;
      },
      Text() {
        return text;
      },
      Version() {
        return version;
      },
      Focused() {
        return false;
      },
    };
  }

  const task = {
    spawn(run: () => Promise<void>) {
      const handle: { cancelled: boolean; cancel: () => void } = {
        cancelled: false,
        cancel() {
          handle.cancelled = true;
        },
      };
      taskHandles.push(handle);
      void Promise.resolve()
        .then(run)
        .catch(() => {});
      return handle;
    },
    wait(seconds: number) {
      taskWaits.push(seconds);
      return new Promise<void>((resolve) => {
        waitResolvers.push(resolve);
      });
    },
    delay(seconds: number, callback: () => void) {
      const handle = {
        seconds,
        run: callback,
        cancelled: false,
        cancel() {
          handle.cancelled = true;
        },
      };
      taskHandles.push(handle);
      return handle;
    },
  };

  const services: Record<string, any> = {
    Sessions: {
      Routed() {
        return sessions.routed;
      },
      Get(id: string) {
        return sessions.byId.get(id);
      },
      RoutedChanged: {
        Connect(handler: () => void) {
          eventHandlers.set("routed-changed", handler);
          let active = true;
          const disconnect = () => {
            if (!active) return;
            active = false;
            if (eventHandlers.get("routed-changed") === handler) eventHandlers.delete("routed-changed");
            disconnected.push("routed-changed");
          };
          hostDisconnects.push(disconnect);
          return { Disconnect: disconnect };
        },
      },
      Changed: {
        Connect(handler: (updated: any) => void) {
          sessionChangedHandler = handler;
          let active = true;
          const disconnect = () => {
            if (!active) return;
            active = false;
            if (sessionChangedHandler === handler) sessionChangedHandler = undefined;
            disconnected.push("session-changed");
          };
          hostDisconnects.push(disconnect);
          return { Disconnect: disconnect };
        },
      },
    },
    Server: {
      IsLive() {
        return serverLive;
      },
      async RpcAsync(rpcId: string, method: string, input: any, opts: any) {
        rpcCalls.push({ rpcId, method, input, options: opts });
        const handler = rpcHandlers.get(method);
        return handler ? await handler(input, opts) : rpcOutput({});
      },
      async RequestAsync(method: string, path: string, body: any, opts: any) {
        requestCalls.push({ method, path, body, options: opts });
        const location = { directory: "C:\\ws" };
        if (method === "POST" && path.startsWith("/api/plugin/check")) {
          return { ok: true, json: { location, data: options.checkedPluginList ?? [] } };
        }
        if (method === "POST" && path.startsWith("/api/plugin/update")) {
          return options.updateResult === false
            ? { ok: false, status: 500, json: {}, error: "" }
            : { ok: true, json: { location } };
        }
        if (method === "GET" && path.startsWith("/api/plugin")) {
          return options.pluginListResult ?? { ok: true, json: { location, data: options.pluginList ?? [] } };
        }
        throw new Error(`unexpected RequestAsync ${method} ${path}`);
      },
      OnEvent(eventName: string) {
        return {
          Connect(handler: (event: any) => void) {
            eventHandlers.set(eventName, handler);
            return {
              Disconnect() {
                eventHandlers.delete(eventName);
                disconnected.push(eventName);
              },
            };
          },
        };
      },
      Connected: {
        Connect(handler: (connected: boolean) => void) {
          connectedHandler = handler;
          let active = true;
          const disconnect = () => {
            if (!active) return;
            active = false;
            if (connectedHandler === handler) connectedHandler = undefined;
            disconnected.push("connected");
          };
          hostDisconnects.push(disconnect);
          return { Disconnect: disconnect };
        },
      },
    },
    Store: {
      Value(name: string, defaults: any) {
        if (!storeApis.has(name)) {
          let value = { ...defaults };
          storeApis.set(name, {
            Get() {
              return value;
            },
            Set(next: any) {
              value = next;
            },
          });
        }
        return storeApis.get(name);
      },
      Memory(name: string, defaults: any) {
        if (!storeMemories.has(name)) {
          let value = defaults && typeof defaults === "object" ? structuredClone(defaults) : defaults;
          storeMemories.set(name, {
            Get() {
              return value;
            },
            Set(next: any) {
              storeMemorySetCounts.set(name, (storeMemorySetCounts.get(name) ?? 0) + 1);
              value = next;
            },
          });
        }
        return storeMemories.get(name);
      },
    },
    Toast: {
      Success(...args: any[]) {
        toasts.push({ level: "success", args });
      },
      Error(...args: any[]) {
        toasts.push({ level: "error", args });
      },
      Info(...args: any[]) {
        toasts.push({ level: "info", args });
      },
      Show(spec: any) {
        const handle = {
          spec,
          dismissed: false,
          Dismiss() {
            handle.dismissed = true;
          },
        };
        toastShows.push(handle);
        return handle;
      },
    },
    Dialog: {
      async ConfirmAsync(input: any) {
        confirmCalls.push(input);
        return confirmResult;
      },
      Open(id: string, data: any) {
        dialogOpens.push({ id, data });
      },
      Close() {},
    },
    Popover: {
      Close() {
        popoverCloses.push("closed");
      },
    },
    System: {
      Now() {
        return nowMs;
      },
      UtcOffset() {
        return 0;
      },
      CopyText(text: string) {
        if (options.copyThrows === true) throw new Error("Clipboard unavailable.");
        copied.push(text);
      },
    },
  };

  if (options.serverKey !== undefined) {
    services.Servers = {
      Current() {
        return serverState.current;
      },
      Changed: {
        Connect(handler: () => void) {
          serverState.changedHandler = handler;
          let active = true;
          return {
            Disconnect() {
              if (!active) return;
              active = false;
              if (serverState.changedHandler === handler) serverState.changedHandler = undefined;
              disconnected.push("servers-changed");
            },
          };
        },
      },
    };
  }

  if (options.hostServices === true) {
    services.Models = {
      List() {
        modelListCalls += 1;
        return modelList;
      },
      SetBadges(badges: any[]) {
        modelBadgesCalls.push(badges.map((badge) => ({ ...badge })));
      },
      Changed: {
        Connect(handler: () => void) {
          modelsChangedHandler = handler;
          let active = true;
          const disconnect = () => {
            if (!active) return;
            active = false;
            if (modelsChangedHandler === handler) modelsChangedHandler = undefined;
            disconnected.push("models-changed");
          };
          hostDisconnects.push(disconnect);
          return { Disconnect: disconnect };
        },
      },
    };
    services.App = {
      VisibilityChanged: {
        Connect(handler: (visible: boolean) => void) {
          visibilityHandler = handler;
          let active = true;
          const disconnect = () => {
            if (!active) return;
            active = false;
            if (visibilityHandler === handler) visibilityHandler = undefined;
            disconnected.push("app-visibility");
          };
          hostDisconnects.push(disconnect);
          return { Disconnect: disconnect };
        },
      },
    };
    services.Notifications = {
      Notify(spec: any) {
        notifications.push(spec);
      },
    };
    services.Composer = {
      PickerChanged: {
        Connect(handler: (kind: string) => void) {
          composerPickerHandler = handler;
          let active = true;
          const disconnect = () => {
            if (!active) return;
            active = false;
            if (composerPickerHandler === handler) composerPickerHandler = undefined;
            disconnected.push("composer-picker");
          };
          hostDisconnects.push(disconnect);
          return { Disconnect: disconnect };
        },
      },
    };
    services.Theme = {
      Current() {
        return { id: themeId, name: themeId, scheme: themeDark ? "dark" : "light" };
      },
      IsDark() {
        return themeDark;
      },
    };
    services.I18n = {
      Locale() {
        return { id: localeId, tag: localeId, name: localeId, direction: "ltr" };
      },
      Date(ms: number, style: string) {
        i18nDateCalls.push({ ms, style });
        return options.i18nDate ? options.i18nDate(ms, style) : `DATE[${style}]${ms}`;
      },
      Number(value: number, format?: any) {
        i18nNumberCalls.push({ value, format });
        return options.i18nNumber ? options.i18nNumber(value, format) : format?.style === "percent" ? `${Math.round(value * 100)}%` : String(value);
      },
    };
  }

  const ui: Record<string, any> = {
    switch: (props: any) => makeNode("switch", props),
    button: (props: any) => makeNode("button", props),
    select: (props: any) => makeNode("select", props),
    field: (props: any) => makeNode("field", props),
    loader: (props: any) => makeNode("loader", props),
    markdown: (props: any) => makeNode("markdown", props),
    dialogHeader: (props: any) => makeNode("dialogHeader", props),
    text: (text: string, props: any = {}) => makeNode("text", { ...props, text }),
    settingsRow: (props: any, child?: any) => makeNode("settingsRow", props, child === undefined ? [] : [child]),
    settingsList: (props: any, rows: any[] = []) => makeNode("settingsList", props, rows),
    col: (props: any, children: any[] = []) => makeNode("col", props, children),
    row: (props: any, children: any[] = []) => makeNode("row", props, children),
    code: (props: any) => makeNode("code", props),
    icon: (name: string, props: any = {}) => makeNode("icon", { ...props, name }),
    divider: (props: any) => makeNode("divider", props),
    badge: (props: any) => makeNode("badge", props),
    progressCircle: (props: any) => makeNode("progressCircle", props),
    each: (items: any[], _key: (item: any, index: number) => string, _version: (item: any, index: number) => string, render: (item: any, index: number) => any) =>
      items.map((item, index) => render(item, index)),
  };

  const getServiceCalls: string[] = [];
  const lazyServiceReads: string[] = [];
  const view = {
    get dark() {
      return themeDark;
    },
    Memo: (key: string, version: string, fn: () => any) => {
      memoCalls.push({ key, version });
      return fn();
    },
  };

  const lazyServices = new Proxy(services, {
    get(target, prop) {
      if (typeof prop === "string") lazyServiceReads.push(prop);
      return target[prop as string];
    },
  });

  const ctx = {
    services: lazyServices,
    GetService(name: string) {
      getServiceCalls.push(name);
      return services[name];
    },
    CreateSignal: createSignal,
    CreateEditor: createEditor,
    AddSettingsPage(page: any) {
      settingsPages.push(page);
    },
    AddComposerPill(pill: any) {
      composerPills.push(pill);
    },
    AddTitlebarItem(spec: any) {
      titlebarItems.push(spec);
      const contribution = {
        refreshCount: 0,
        Refresh() {
          contribution.refreshCount += 1;
        },
      };
      titlebarContributions.push(contribution);
      return contribution;
    },
    AddCommand(command: any) {
      commands.push(command);
    },
    AddDialog(dialog: any) {
      dialogs.push(dialog);
    },
    Disposing: {
      Connect(handler: () => void) {
        disposingHandler = handler;
        return { Disconnect() {} };
      },
    },
  };

  function boot() {
    const moduleObject: { exports: any } = { exports: {} };
    const pluginModule = { defineWindow: (setup: (value: any) => void) => ({ setup }) };
    const fakeRequire = (specifier: string) => {
      if (specifier === "@opencode/plugin") return pluginModule;
      if (specifier === "@opencode/ui") return ui;
      if (specifier === "./helpers.js") return helpers;
      throw new Error(`unexpected require(${JSON.stringify(specifier)})`);
    };
    const load = new Function("require", "module", "exports", "task", readFileSync(runeInitPath, "utf8"));
    load(fakeRequire, moduleObject, moduleObject.exports, task);
    const window = moduleObject.exports;
    window.setup(ctx);
    return window;
  }

  return {
    boot,
    view,
    ui,
    rpcCalls,
    rpcHandlers,
    toasts,
    toastShows,
    requestCalls,
    memoCalls,
    dialogOpens,
    confirmCalls,
    copied,
    disconnected,
    settingsPages,
    composerPills,
    titlebarItems,
    titlebarContributions,
    popoverCloses,
    commands,
    dialogs,
    taskHandles,
    taskWaits,
    sessions,
    modelBadgesCalls,
    modelListCallCount: () => modelListCalls,
    notifications,
    i18nDateCalls,
    i18nNumberCalls,
    getServiceCalls,
    lazyServiceReads,
    eventSubscriptions: () => [...eventHandlers.keys()],
    emit(name: string, data: any, serverId?: string) {
      const event = serverId === undefined ? { type: name, data } : { type: name, data, serverId };
      for (const [key, handler] of eventHandlers.entries()) {
        if (key === name || (key.endsWith(".") && name.startsWith(key))) {
          handler(event);
        }
      }
    },
    switchServer(value: string) {
      serverState.current = value;
      if (serverState.changedHandler) serverState.changedHandler();
    },
    setServerKeyWithoutChanged(value: string) {
      serverState.current = value;
    },
    emitRoutedChanged() {
      const handler = eventHandlers.get("routed-changed");
      if (handler) handler();
    },
    emitSessionChanged(session: any) {
      if (sessionChangedHandler) sessionChangedHandler(session);
    },
    setConnected(value: boolean) {
      if (connectedHandler) connectedHandler(value);
    },
    setServerLive(value: boolean) {
      serverLive = value;
    },
    setModels(next: any[]) {
      modelList = next;
    },
    emitModelsChanged() {
      if (modelsChangedHandler) modelsChangedHandler();
    },
    emitVisibility(visible: boolean) {
      if (visibilityHandler) visibilityHandler(visible);
    },
    emitPickerChanged(kind: string) {
      if (composerPickerHandler) composerPickerHandler(kind);
    },
    setNow(next: number) {
      nowMs = next;
    },
    setLocale(next: string) {
      localeId = next;
    },
    setTheme(next: { id?: string; dark?: boolean }) {
      if (next.id !== undefined) themeId = next.id;
      if (next.dark !== undefined) themeDark = next.dark;
    },
    async advancePoll() {
      const resolve = waitResolvers.shift();
      if (resolve) resolve();
      await flushMicrotasks();
    },
    dispose(includeHostCleanup = true) {
      if (disposingHandler) disposingHandler();
      if (includeHostCleanup) for (const disconnect of hostDisconnects.splice(0)) disconnect();
    },
    signalFires() {
      return signals.reduce((total, signal) => total + signal.fireCount, 0);
    },
    versionReads() {
      return signals.reduce((total, signal) => total + signal.versionReads, 0);
    },
    storeValue(name: string) {
      const api = storeApis.get(name);
      return api ? api.Get() : undefined;
    },
    storeMemory(name: string) {
      const api = storeMemories.get(name);
      return api ? api.Get() : undefined;
    },
    storeMemorySets(name: string) {
      return storeMemorySetCounts.get(name) ?? 0;
    },
  };
}

type RuneHarness = ReturnType<typeof createRuneHarness>;

const SECTION_TITLES = [
  "Desktop & TUI",
  "Updates",
  "Integrations & Sign-in",
  "Code Mode",
  "MCP Forwarding",
  "Quota Bridge",
];

async function bootWithSettings(settings: Record<string, any> = {}) {
  const harness = createRuneHarness();
  harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload(settings)));
  harness.boot();
  await flushMicrotasks();
  return harness;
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
    const fsServer = {
      name: "fs",
      type: "local",
      status: "connected",
      codeModeEligible: true,
      forwardEligible: true,
      disabled: false,
      codemode: true,
    };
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

  test("settings MCP switches remove stale servers, show the custom-list banner, and allow all servers", async () => {
    const fsServer = {
      name: "fs",
      type: "local",
      status: "connected",
      codeModeEligible: true,
      forwardEligible: true,
      disabled: false,
      codemode: true,
    };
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
    expect(lastInput(bannerHarness, "updateSettings")).toEqual({ codeMode: { mcpAllow: [] } });

    const staleHarness = await bootWithSettings(custom);
    staleHarness.rpcHandlers.set("updateSettings", async () => rpcOutput(settingsPayload()));
    const staleTree = staleHarness.settingsPages[0].render(staleHarness.view);
    expect(findByKey(staleTree, "agy-mcp-codeMode-ghost-remove").props).toMatchObject({ text: "Remove" });
    expect(findByKey(staleTree, "agy-mcp-codeMode-blocked-ghost-remove")).toBeDefined();
    findByKey(staleTree, "agy-mcp-codeMode-ghost-remove").props.onPress();
    await flushMicrotasks();
    expect(lastInput(staleHarness, "updateSettings")).toEqual({ codeMode: { mcpAllow: ["fs"], mcpDeny: ["blocked-ghost"] } });

    const toggleHarness = await bootWithSettings(custom);
    toggleHarness.rpcHandlers.set("updateSettings", async () => rpcOutput(settingsPayload()));
    findByKey(toggleHarness.settingsPages[0].render(toggleHarness.view), "agy-mcp-codeMode-fs-switch").props.onChange({ checked: false });
    await flushMicrotasks();
    expect(lastInput(toggleHarness, "updateSettings")).toEqual({ codeMode: { mcpAllow: ["ghost"], mcpDeny: ["blocked-ghost", "fs"] } });

    // Without an explicit allowlist there is no banner row.
    const normalHarness = await bootWithSettings({ availableMcpServers: [fsServer] });
    const normalNodes = collectNodes(normalHarness.settingsPages[0].render(normalHarness.view));
    expect(normalNodes.some((node) => node.props?.id === "agy-codemode-allowlist")).toBe(false);
    expect(normalNodes.some((node) => node.props?.key === "agy-codemode-allow-all")).toBe(false);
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
      "Sign in with a personal Google account when no account is connected in OpenCode.",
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
    const harness = createRuneHarness();
    let payload = settingsPayload();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(payload));
    harness.rpcHandlers.set("updateSettings", async (input: any) => {
      payload = settingsPayload({ effective: { gui: { quotaPill: input.gui.quotaPill } }, overrides: { gui: { quotaPill: input.gui.quotaPill } } });
      return rpcOutput(payload);
    });
    harness.boot();
    await flushMicrotasks();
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
    expect(harness.toasts.at(-1)).toEqual({
      level: "error",
      args: ["Antigravity", "Enter a whole number from 1 to 65535, or leave empty for automatic."],
    });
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
    expect(harness.toasts.at(-1)).toEqual({
      level: "error",
      args: ["Antigravity", "Quota bridge token must be at least 32 characters."],
    });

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
    const portMessage = "Enter a whole number from 1 to 65535, or leave empty for automatic.";
    const tokenShortMessage = "Quota bridge token must be at least 32 characters.";
    const tokenWhitespaceMessage = "Remove spaces at the start or end of the token.";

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
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity", "Settings storage is unavailable."] });
    expect(tokenField.props.editor.Text()).toBe(token);

    findByKey(page.render(harness.view), "agy-quota-bridge-token-clear").props.onPress();
    await flushMicrotasks();
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Antigravity", "Settings storage is unavailable."] });
    expect(tokenField.props.editor.Text()).toBe(token);
  });

  test("state_changed toasts once per block transition and refreshes quota on clear", async () => {
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "raw quota text" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    const toastCount = harness.toasts.length;

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    expect(harness.toasts).toHaveLength(toastCount);

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    expect(harness.toasts).toHaveLength(toastCount + 1);
    expect(harness.toasts.at(-1)).toEqual({
      level: "info",
      args: ["Antigravity paused", "Antigravity quota is paused during cooldown."],
    });
    const blockedCalls = quotaCalls();

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 30000,
      message: "Antigravity cooldown active.",
    });
    expect(harness.toasts).toHaveLength(toastCount + 1);
    expect(quotaCalls()).toBe(blockedCalls);

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    await flushMicrotasks();
    expect(harness.toasts).toHaveLength(toastCount + 2);
    expect(harness.toasts.at(-1)).toEqual({
      level: "success",
      args: ["Antigravity resumed", "Antigravity quota checks are active again."],
    });
    expect(quotaCalls()).toBe(blockedCalls + 1);

    harness.emit("rpc.agy-client.state_changed", {
      kind: "tos_disabled",
      message: "Antigravity access is disabled on this account for a Terms of Service violation.",
    });
    expect(harness.toasts.at(-1)).toEqual({
      level: "error",
      args: [
        "Antigravity paused",
        "Google disabled Antigravity on this account for a Terms of Service violation.",
      ],
    });
    expect(quotaCalls()).toBe(blockedCalls + 1);
  });

  test("running quota opens the quota dialog and clears loading when quota_updated arrives in flight", async () => {
    const harness = createRuneHarness();
    let quotaCalls = 0;
    let resolveQuota: ((value: any) => void) | undefined;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return Promise.resolve(rpcOutput({ entries: [], text: "initial quota text" }));
      }
      return new Promise((resolve) => {
        resolveQuota = resolve;
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    resolveQuota?.(
      rpcOutput({
        entries: [
          {
            name: "claude",
            label: "Claude",
            percentRemaining: 40,
            resetTimeIso: new Date(NOW + 2 * 60 * 60 * 1000).toISOString(),
          },
        ],
        text: "raw quota text",
      }),
    );
    await flushMicrotasks();

    const quotaDialog = harness.dialogOpens.at(-1);
    expect(quotaDialog?.id).toBe("quota");
    expect(quotaDialog?.data.text).toContain("Claude");
    expect(quotaDialog?.data.text).toContain("40%");
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY");
  });

  test("refreshQuota fires changed once on success and once on error", async () => {
    const harness = createRuneHarness();
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" });
      }
      if (quotaCalls === 2) {
        return rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 50 }], text: "" });
      }
      throw { message: "Quota request failed." };
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    const harness = createRuneHarness();
    let quotaCalls = 0;
    let resolveQuota: ((value: any) => void) | undefined;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return Promise.resolve(
          rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
        );
      }
      return new Promise((resolve) => {
        resolveQuota = resolve;
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const pill = harness.composerPills[0];
    const firesBefore = harness.signalFires();
    const handlesBefore = harness.taskHandles.length;
    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    expect(resolveQuota).toBeDefined();
    expect(harness.popoverCloses).toEqual([]);

    const rowTexts = (menu: any) => collectNodes(findByKey(menu, "agy-pill-action-quota")).filter((n) => n.type === "text").map((n) => n.props.text);
    expect(rowTexts(pill.renderMenu(harness.view, { sessionId: "s2" }))).toContain("refreshing…");

    resolveQuota?.(
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 60 }], text: "" }),
    );
    await flushMicrotasks();
    expect(harness.signalFires() - firesBefore).toBe(2);
    expect(harness.popoverCloses).toEqual([]);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 60%");
    expect("rows" in pill.show({ sessionId: "s2" })).toBe(false);
    expect(rowTexts(pill.renderMenu(harness.view, { sessionId: "s2" }))).toContain("updated");

    const feedbackHandle = (harness.taskHandles as any[])
      .slice(handlesBefore)
      .find((handle) => typeof handle.run === "function" && handle.seconds === 2.5);
    expect(feedbackHandle).toBeDefined();
    expect(feedbackHandle.cancelled).toBe(false);

    const firesBeforeClear = harness.signalFires();
    feedbackHandle.run();
    expect(harness.signalFires() - firesBeforeClear).toBe(1);
    expect(rowTexts(pill.renderMenu(harness.view, { sessionId: "s2" }))).toContain("Updated 22:13");
  });

  test("manual Refresh quota click shows updated feedback when quota_updated SSE arrives before the RPC resolves", async () => {
    const harness = createRuneHarness();
    let quotaCalls = 0;
    let resolveQuota: ((value: any) => void) | undefined;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return Promise.resolve(
          rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
        );
      }
      return new Promise((resolve) => {
        resolveQuota = resolve;
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const pill = harness.composerPills[0];
    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    expect(resolveQuota).toBeDefined();

    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "claude", label: "Claude", percentRemaining: 55 }],
      updatedAt: NOW + 1000,
    });
    resolveQuota?.(
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 60 }], text: "" }),
    );
    await flushMicrotasks();

    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 55%");
    const quotaNode = findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota");
    const quotaTexts = collectNodes(quotaNode).filter((n) => n.type === "text");
    expect(quotaTexts.some((n) => n.props.text === "updated" && n.props.color === "status-success")).toBe(true);
  });

  test("manual Refresh quota click during an active cooldown shows an info toast without issuing a quota RPC", async () => {
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    const quotaCallsBefore = harness.rpcCalls.filter((call) => call.method === "quota").length;
    const toastCountBefore = harness.toasts.length;
    const handlesBefore = harness.taskHandles.length;
    const pill = harness.composerPills[0];
    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();

    expect(harness.rpcCalls.filter((call) => call.method === "quota")).toHaveLength(quotaCallsBefore);
    expect(harness.taskHandles).toHaveLength(handlesBefore);
    expect(harness.toasts.slice(toastCountBefore)).toEqual([
      { level: "info", args: ["Antigravity Quota", "Antigravity cooldown active."] },
    ]);
    const quotaNode = findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota");
    const quotaTexts = collectNodes(quotaNode).filter((n) => n.type === "text");
    expect(quotaTexts.some((n) => n.props.text === "Updated 22:13" && n.props.color === "text-weaker")).toBe(true);
  });

  test("disposing while updated feedback is active cancels the 2.5s delay timer cleanly", async () => {
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const pill = harness.composerPills[0];
    const handlesBefore = harness.taskHandles.length;
    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota").props.onPress();
    await flushMicrotasks();
    const activeTexts = collectNodes(findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota")).filter((n) => n.type === "text");
    expect(activeTexts.some((n) => n.props.text === "updated" && n.props.color === "status-success")).toBe(true);

    const feedbackHandle = (harness.taskHandles as any[])
      .slice(handlesBefore)
      .find((handle) => typeof handle.run === "function" && handle.seconds === 2.5);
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
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => rpcOutput({ entries: [], text: "" }));
    harness.boot();
    await flushMicrotasks();

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    expect(harness.storeMemory("agy-quota-state-v1").quotaSessionId).toBe("");
    harness.dispose();

    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
    expect(harness.rpcCalls.filter((call) => call.method === "quota")).toHaveLength(0);
    expect(harness.storeMemory("agy-quota-state-v1").quotaSessionId).toBe("");

    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "claude", label: "Claude", percentRemaining: 55 }],
      updatedAt: NOW + 1000,
    });

    const pillComp = harness.composerPills.at(-1);
    const pill = pillComp.show({ sessionId: "s2" });
    expect(pill.label).toBe("AGY 55%");
    const menu = pillComp.renderMenu(harness.view, { sessionId: "s2" });
    expect(collectNodes(menu).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);
    expect(collectNodes(findByKey(menu, "agy-pill-row-top-bucket-0")).filter((n) => n.type === "text").map((n) => n.props.text)).toEqual(["Claude", "55%"]);
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaSessionId: "s2",
      quotaEntries: [{ name: "claude", label: "Claude", percentRemaining: 55 }],
      quotaUpdatedAt: NOW + 1000,
      block: { kind: "none" },
      alert: "",
    });
  });

  test("running quota still shows the quota error toast when state_changed arrives before RPC failure", async () => {
    const harness = createRuneHarness();
    let quotaCalls = 0;
    let rejectQuota: ((err: any) => void) | undefined;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return Promise.resolve(
          rpcOutput({
            entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
            text: "initial quota text",
          }),
        );
      }
      return new Promise((_resolve, reject) => {
        rejectQuota = reject;
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
    const toastCount = harness.toasts.length;

    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(rejectQuota).toBeDefined();

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    rejectQuota?.({ type: "rpc.quota", message: "Quota RPC failed" });
    await flushMicrotasks();

    expect(harness.dialogOpens.some((dialog) => dialog.id === "quota")).toBe(false);
    expect(harness.toasts.slice(toastCount)).toEqual([
      { level: "error", args: ["Antigravity Quota", "Quota RPC failed"] },
    ]);
  });

  test("session_reset clears cached quota, toasts, and refreshes the active session", async () => {
    let percentRemaining = 82;
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining }],
        text: "raw quota text",
      }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    expect(harness.toasts.at(-1)).toEqual({ level: "info", args: ["Antigravity", "Antigravity session reset."] });
    expect(harness.rpcCalls.filter((call) => call.method === "quota").length).toBe(quotaCalls + 1);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 40%");

    harness.sessions.routed = undefined;
    harness.emit("rpc.agy-client.session_reset", { sessionID: "s2" });
    await flushMicrotasks();
    expect(harness.rpcCalls.filter((call) => call.method === "quota").length).toBe(quotaCalls + 1);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY");
  });

  test("copy failures report an error toast without a success toast", async () => {
    const harness = createRuneHarness({ copyThrows: true });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.boot();
    await flushMicrotasks();

    const statusTree = harness.dialogs[0].render(harness.view, { data: { markdown: "# Status" } });
    findByKey(statusTree, "agy-status-dialog-copy").props.onPress();
    expect(harness.toasts.at(-1)).toEqual({ level: "error", args: ["Copied Antigravity status", "Clipboard unavailable."] });
    expect(harness.toasts.some((toast) => toast.level === "info")).toBe(false);
    expect(harness.copied).toEqual([]);
  });

  test("the automatic update check requests the plugin list and update status", async () => {
    const harness = createRuneHarness({
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        {
          id: "opencode-agy-client",
          source: { type: "package", target: "opencode-agy-client", version: "9.9.9", outdated: true },
        },
      ],
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.boot();
    await flushMicrotasks();

    const autoCheck = harness.taskHandles.find((handle: any) => typeof handle.run === "function") as any;
    expect(autoCheck.seconds).toBe(1.5);
    autoCheck.run();
    await flushMicrotasks();

    expect(harness.requestCalls).toEqual([
      { method: "GET", path: "/api/plugin", body: undefined, options: { timeout: 30 } },
      { method: "POST", path: "/api/plugin/check", body: { target: "opencode-agy-client" }, options: { timeout: 30 } },
    ]);
    expect(harness.toastShows).toHaveLength(1);
    expect(harness.toastShows[0].spec).toMatchObject({
      title: "Antigravity Update Available",
      description: "Update available for Antigravity plugin (current: 9.9.9).",
      variant: "default",
      duration: 10,
    });
    expect(harness.toastShows[0].spec.actions[0]).toMatchObject({ label: "Install update", variant: "primary" });
  });

  test("automatic update checks follow the effective setting and keep the stored preference in sync", async () => {
    const harness = createRuneHarness({
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        { id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client", version: "1.0.0" } },
      ],
    });
    harness.rpcHandlers.set("getSettings", async () =>
      rpcOutput(settingsPayload({ effective: { updates: { autoCheck: false } } })),
    );
    harness.rpcHandlers.set("updateSettings", async (input: any) =>
      rpcOutput(
        settingsPayload({
          effective: { updates: { autoCheck: input.updates.autoCheck } },
          overrides: { updates: { autoCheck: input.updates.autoCheck } },
        }),
      ),
    );
    harness.boot();
    await flushMicrotasks();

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

    const pendingSnapshot = createRuneHarness();
    pendingSnapshot.rpcHandlers.set("getSettings", () => new Promise(() => {}));
    pendingSnapshot.boot();
    await flushMicrotasks();
    pendingSnapshot.commands.find((command) => command.id === "update.auto").run();
    await flushMicrotasks();
    expect(pendingSnapshot.storeValue("update-prefs")).toEqual({ autoCheck: false, lastCheckedAt: 0 });
    expect(pendingSnapshot.toasts.at(-1)).toEqual({
      level: "info",
      args: ["Antigravity", "Automatic update checks are off."],
    });
  });

  test("reconnect reloads settings and refreshes quota once, and skips the quota refresh during a block", async () => {
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    const harness = createRuneHarness();
    let transient = false;
    const transientError = { type: "rpc.plugin", message: "RPC is unavailable: agy-client" };
    harness.rpcHandlers.set("getSettings", async () => {
      if (transient) throw transientError;
      return rpcOutput(settingsPayload());
    });
    harness.rpcHandlers.set("quota", async () => {
      if (transient) throw transientError;
      return rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
        text: "",
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const retryStart = harness.taskHandles.length;
    transient = true;
    harness.setConnected(false);
    harness.setConnected(true);
    await flushMicrotasks();

    const retries = harness.taskHandles.slice(retryStart) as any[];
    expect(retries).toHaveLength(2);
    expect(retries.map((handle) => handle.seconds)).toEqual([1.5, 1.5]);
    expect(harness.toasts).toEqual([]);

    const page = harness.settingsPages[0];
    findByKey(page.render(harness.view), "agy-gui-quota-pill-select");
    expect(
      collectNodes(page.render(harness.view)).filter((node) => node.type === "settingsRow" && node.props.key === "agy-notice-error"),
    ).toEqual([]);

    const pillComp = harness.composerPills[0];
    let pill = pillComp.show({ sessionId: "s2" });
    expect(pill.label).toBe("AGY 82%");
    expect(collectNodes(pillComp.renderMenu(harness.view, { sessionId: "s2" })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);

    transient = false;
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
    const harness = createRuneHarness();
    let transient = false;
    const transientError = { type: "rpc.plugin", message: "RPC is unavailable: agy-client" };
    harness.rpcHandlers.set("getSettings", async () => {
      if (transient) throw transientError;
      return rpcOutput(settingsPayload());
    });
    harness.rpcHandlers.set("quota", async () => {
      if (transient) throw transientError;
      return rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
        text: "",
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const settingsBefore = harness.rpcCalls.filter((call) => call.method === "getSettings").length;
    const quotaBefore = harness.rpcCalls.filter((call) => call.method === "quota").length;
    let retryCursor = harness.taskHandles.length;
    transient = true;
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
    const harness = createRuneHarness();
    let transient = false;
    const transientError = { type: "rpc.plugin", message: "RPC is unavailable: agy-client" };
    harness.rpcHandlers.set("getSettings", async () => {
      if (transient) throw transientError;
      return rpcOutput(settingsPayload());
    });
    harness.rpcHandlers.set("quota", async () => {
      if (transient) throw transientError;
      return rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
        text: "",
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const retryStart = harness.taskHandles.length;
    transient = true;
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
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const count = (method: string) => harness.rpcCalls.filter((call) => call.method === method).length;
    const settingsBefore = count("getSettings");
    const quotaBefore = count("quota");
    const handlesBefore = harness.taskHandles.length;

    harness.emit("rpc.agy-client.state_changed", {
      kind: "tos_disabled",
      message: "Antigravity access is disabled on this account for a Terms of Service violation.",
    });
    harness.setConnected(false);
    harness.setConnected(true);
    await flushMicrotasks();

    expect(count("getSettings")).toBe(settingsBefore + 1);
    expect(count("quota")).toBe(quotaBefore);
    expect(harness.taskHandles).toHaveLength(handlesBefore);
    const toastsAfterTos = harness.toasts.length;

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    harness.emitRoutedChanged();
    await flushMicrotasks();

    expect(count("quota")).toBe(quotaBefore);
    expect(harness.taskHandles).toHaveLength(handlesBefore);
    expect(harness.toasts).toHaveLength(toastsAfterTos);

    const inflight = createRuneHarness();
    const deferred: { reject?: (err: any) => void } = {};
    inflight.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    inflight.rpcHandlers.set(
      "quota",
      () =>
        new Promise((_resolve, reject) => {
          deferred.reject = reject;
        }),
    );
    inflight.sessions.routed = { id: "s3", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    inflight.sessions.byId.set("s3", inflight.sessions.routed);
    inflight.boot();
    await flushMicrotasks();
    expect(deferred.reject).toBeDefined();

    inflight.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    const inflightHandles = inflight.taskHandles.length;
    deferred.reject?.({ type: "rpc.plugin", message: "RPC is unavailable: agy-client" });
    await flushMicrotasks();
    expect(inflight.taskHandles).toHaveLength(inflightHandles);
  });

  test("the background update notice offers a clickable install action with a persistent loading toast", async () => {
    const harness = createRuneHarness({
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        {
          id: "opencode-agy-client",
          source: { type: "package", target: "opencode-agy-client", version: "9.9.9", outdated: true },
        },
      ],
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.boot();
    await flushMicrotasks();

    const autoCheck = harness.taskHandles.find((handle: any) => typeof handle.run === "function") as any;
    autoCheck.run();
    await flushMicrotasks();

    expect(harness.toastShows).toHaveLength(1);
    const notice = harness.toastShows[0].spec;
    expect(notice).toMatchObject({
      title: "Antigravity Update Available",
      description: "Update available for Antigravity plugin (current: 9.9.9).",
      variant: "default",
      duration: 10,
    });
    expect(notice.actions).toHaveLength(1);
    expect(notice.actions[0]).toMatchObject({ label: "Install update", variant: "primary" });

    notice.actions[0].run();
    expect(harness.toastShows).toHaveLength(2);
    expect(harness.toastShows[1].spec).toEqual({
      title: "Updating Antigravity plugin",
      description: "Downloading and installing update...",
      variant: "loading",
      persistent: true,
    });
    await flushMicrotasks();

    expect(harness.requestCalls.map((call) => call.path)).toEqual([
      "/api/plugin",
      "/api/plugin/check",
      "/api/plugin/update",
    ]);
    expect(harness.requestCalls[2].body).toEqual({ targets: ["opencode-agy-client"] });
    expect(harness.requestCalls[2].options).toEqual({ timeout: 120 });
    expect(harness.toastShows[1].dismissed).toBe(true);
    expect(harness.toasts.at(-1)).toEqual({
      level: "success",
      args: [
        "Antigravity Updated",
        "Antigravity plugin updated. Restart OpenCode Rune to load UI changes.",
      ],
    });

    harness.sessions.byId.set("s2", { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro" });
    const updateRow = findByKey(harness.composerPills[0].renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-update");
    expect(collectNodes(updateRow).filter((n) => n.type === "text").map((n) => n.props.text)).toContain("Check for updates");
  });

  test("a failed manual install reports an error and dismisses the loading toast", async () => {
    const harness = createRuneHarness({
      updateResult: false,
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        {
          id: "opencode-agy-client",
          source: { type: "package", target: "opencode-agy-client", version: "9.9.9", outdated: true },
        },
      ],
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.boot();
    await flushMicrotasks();

    harness.commands.find((command) => command.id === "update.check").run();
    await flushMicrotasks();

    expect(harness.confirmCalls).toHaveLength(1);
    expect(harness.toastShows).toHaveLength(1);
    expect(harness.toastShows[0].spec).toMatchObject({ title: "Updating Antigravity plugin", variant: "loading", persistent: true });
    expect(harness.toastShows[0].dismissed).toBe(true);
    expect(harness.toasts.at(-1)).toEqual({
      level: "error",
      args: ["Antigravity Updates", "Update failed. Check your plugin list and try again."],
    });
  });

  test("plugin update checks pass the routed session directory", async () => {
    const harness = createRuneHarness({
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        { id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client", version: "1.0.0" } },
      ],
    });
    harness.sessions.routed = { id: "s4", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s4", harness.sessions.routed);
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.boot();
    await flushMicrotasks();

    harness.commands.find((command) => command.id === "update.check").run();
    await flushMicrotasks();

    expect(harness.requestCalls.map((call) => call.path)).toEqual([
      "/api/plugin",
      "/api/plugin/check",
    ]);
    expect(harness.requestCalls.map((call) => call.options)).toEqual([
      { directory: "C:\\ws", timeout: 30 },
      { directory: "C:\\ws", timeout: 30 },
    ]);
  });

  test("the automatic update check defers during cold boot until the server connects", async () => {
    const harness = createRuneHarness({
      isLive: false,
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        {
          id: "opencode-agy-client",
          source: { type: "package", target: "opencode-agy-client", version: "9.9.9", outdated: true },
        },
      ],
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.boot();
    await flushMicrotasks();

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
    expect(harness.toastShows[0].spec).toMatchObject({
      title: "Antigravity Update Available",
      description: "Update available for Antigravity plugin (current: 9.9.9).",
      variant: "default",
      duration: 10,
    });
  });

  test("background auto-check failures stay silent while manual checks show an error toast", async () => {
    const errorMessage =
      "GET /api/plugin: connection failed: No connection could be made because the target machine actively refused it. (os error 10061)";
    const harness = createRuneHarness({
      isLive: true,
      pluginListResult: { ok: false, error: errorMessage },
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.boot();
    await flushMicrotasks();

    const autoCheck = harness.taskHandles.find((handle: any) => typeof handle.run === "function" && handle.seconds === 1.5) as any;
    autoCheck.run();
    await flushMicrotasks();

    expect(harness.requestCalls).toHaveLength(1);
    expect(harness.requestCalls[0].path).toBe("/api/plugin");
    expect(harness.toasts).toHaveLength(0);

    harness.commands.find((command) => command.id === "update.check").run();
    await flushMicrotasks();

    expect(harness.toasts.at(-1)).toEqual({
      level: "error",
      args: ["Antigravity Updates", errorMessage],
    });
  });

  test("Reset all confirms through the dialog and calls resetSettings", async () => {
    const harness = await bootWithSettings({ overrides: { gui: { quotaPill: false } } });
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
    expect(harness.confirmCalls[0]).toEqual({
      title: "Reset Antigravity settings",
      body: "Clear 1 saved setting and restore defaults?",
      confirmLabel: "Reset all settings",
      destructive: true,
    });
    expect(lastInput(harness, "resetSettings")).toEqual({});
    expect(harness.toasts.at(-1)).toEqual({ level: "success", args: ["Antigravity", "Settings reset to defaults."] });

    const declined = createRuneHarness({ confirmResult: false });
    declined.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload({ overrides: { gui: { quotaPill: false } } })));
    declined.boot();
    await flushMicrotasks();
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

  test("ComposerPill hides for other providers and when gui.quotaPill is false", async () => {
    const harness = await bootWithSettings();
    expect(harness.composerPills).toHaveLength(1);
    expect(harness.composerPills[0].id).toBe("quota");

    harness.sessions.byId.set("s1", { id: "s1", providerId: "opencode", modelId: "gpt-5" });
    expect(harness.composerPills[0].show({ sessionId: "s1" })).toBeNull();

    harness.sessions.byId.set("s2", { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro" });
    expect(harness.composerPills[0].show({ sessionId: "s2" })).not.toBeNull();

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: false } } }));
    expect(harness.composerPills[0].show({ sessionId: "s2" })).toBeNull();
  });

  test("ComposerPill renders quota rows, alerts, and pauses fetches during a block", async () => {
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "raw quota text" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    ).toEqual([
      "agy-pill-row-bucket-0",
      "agy-pill-action-status",
      "agy-pill-action-status-verbose",
      "agy-pill-action-quota",
      "agy-pill-action-refresh",
      "agy-pill-action-update",
    ]);

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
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

    harness.emit("rpc.agy-client.state_changed", {
      kind: "tos_disabled",
      message: "Antigravity access is disabled on this account for a Terms of Service violation.",
    });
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
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "raw quota text" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    expect(menuTexts).toEqual([
      "Gemini 2.5 Pro",
      "82%",
      "good",
      "Show status",
      "Show verbose status",
      "Refresh quota",
      "Updated 22:13",
      "Refresh session",
      "Check for updates",
    ]);

    const statusAction = findByKey(menu, "agy-pill-action-status");
    expect(typeof statusAction.props.onPress).toBe("function");
    const quotaAction = findByKey(menu, "agy-pill-action-quota");
    expect(typeof quotaAction.props.onPress).toBe("function");
    const quotaIcon = collectNodes(quotaAction).find((node) => node.type === "icon");
    expect(quotaIcon?.props).toEqual({ size: 13, name: "refresh" });
    const quotaActionTexts = collectNodes(quotaAction).filter((node) => node.type === "text");
    expect(quotaActionTexts.map((node) => node.props.text)).toEqual(["Refresh quota", "Updated 22:13"]);
    expect(quotaActionTexts[1].props).toMatchObject({ size: 11, tabular: true, color: "text-weaker" });

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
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
      {
        name: "gemini-weekly-a",
        label: "Weekly A",
        percentRemaining: 50,
        resetTimeIso: new Date(NOW + 5 * day).toISOString(),
      },
      {
        name: "gemini-weekly-b",
        label: "Weekly B",
        percentRemaining: 40,
        resetTimeIso: new Date(NOW + 6 * day).toISOString(),
      },
    ];
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => rpcOutput({ entries: weeklyEntries, text: "" }));
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({
        entries: [
          {
            name: "gemini-2.5-pro",
            label: "Gemini 2.5 Pro",
            percentRemaining: 100,
            resetTimeIso: new Date(NOW + 2 * 60 * 60 * 1000).toISOString(),
          },
        ],
        text: "",
      }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("status", async () => rpcOutput({ summary: "Bridge ready", markdown: "# Antigravity" }));
    let quotaCalls = 0;
    let resolveQuota: ((value: any) => void) | undefined;
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return Promise.resolve(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "raw quota text" }));
      }
      return new Promise((resolve) => {
        resolveQuota = resolve;
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    expect(loadingQuotaTexts.map((node) => node.props.text)).toEqual([
      "Refresh quota",
      "refreshing…",
    ]);
    expect(loadingQuotaTexts[1].props).toMatchObject({ size: 11, tabular: true, color: "text-weak" });

    resolveQuota?.(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "raw quota text" }));
    await flushMicrotasks();
    expect(harness.popoverCloses).toEqual(["closed"]);
    expect(harness.dialogOpens.length).toBe(dialogOpensBefore);
    const settledQuotaAction = findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-quota");
    const settledQuotaTexts = collectNodes(settledQuotaAction).filter((node) => node.type === "text");
    expect(settledQuotaTexts.map((node) => node.props.text)).toEqual(["Refresh quota", "updated"]);
    expect(settledQuotaTexts[1].props).toMatchObject({ size: 11, tabular: true, color: "status-success" });

    findByKey(pill.renderMenu(harness.view, { sessionId: "s2" }), "agy-pill-action-refresh").props.onPress();
    await flushMicrotasks();
    expect(harness.popoverCloses).toEqual(["closed", "closed"]);
    expect(lastInput(harness, "reset")).toEqual({ sessionID: "s2" });
    expect(harness.toasts.at(-1)).toEqual({
      level: "success",
      args: [
        "Antigravity session refreshed",
        "OpenCode keeps your chat history. Your next message starts a new Antigravity session.",
      ],
    });

  });

  test("commands respect gui.commands and open status and quota dialogs", async () => {
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("status", async () => rpcOutput({ summary: "Bridge ready", markdown: "# Antigravity\nAll good" }));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({
        entries: [
          {
            name: "gemini",
            label: "Gemini",
            percentRemaining: 40,
            resetTimeIso: new Date(NOW + 2 * 60 * 60 * 1000).toISOString(),
          },
        ],
        text: "raw quota text",
      }),
    );
    harness.sessions.routed = { id: "s3", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s3", harness.sessions.routed);
    harness.rpcHandlers.set("updateSettings", async (input: any) =>
      rpcOutput(
        settingsPayload({
          effective: { updates: { autoCheck: input.updates.autoCheck } },
          overrides: { updates: { autoCheck: input.updates.autoCheck } },
        }),
      ),
    );
    harness.boot();
    await flushMicrotasks();

    expect(harness.commands.map((command) => command.id)).toEqual([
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
    }

    harness.commands.find((command) => command.id === "status").run();
    await flushMicrotasks();
    expect(harness.dialogOpens.at(-1)).toEqual({
      id: "status",
      data: { title: "Antigravity Status", markdown: "# Antigravity\nAll good" },
    });
    expect(lastInput(harness, "status")).toEqual({ sessionID: "s3" });
    expect(harness.rpcCalls.filter((call) => call.method === "status").at(-1)?.options).toEqual({
      directory: "C:\\ws",
      timeout: 30,
    });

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
    const versions = harness.memoCalls
      .filter((call) => call.key === "agy-settings-actions")
      .map((call) => call.version);
    expect(versions).toHaveLength(2);
    expect(versions[1]).toBe(versions[0]);

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: false } } }));
    page.renderActions(harness.view);
    const updated = harness.memoCalls
      .filter((call) => call.key === "agy-settings-actions")
      .map((call) => call.version);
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
    expect(collectNodes(quotaTree).find((node) => node.type === "dialogHeader")?.props).toMatchObject({
      title: "Antigravity Quota",
      description: "Remaining Antigravity model quota",
    });
    const codeNode = collectNodes(quotaTree).find((node) => node.type === "code");
    expect(codeNode?.props.content).toBe("Gemini  ████░░░░░░   40%");
    findByKey(quotaTree, "agy-quota-dialog-copy").props.onPress();
    expect(harness.copied.at(-1)).toBe("Gemini  ████░░░░░░   40%");
    expect(harness.toasts.at(-1)).toEqual({ level: "info", args: ["Copied Antigravity quota"] });
  });

  test("Store.Memory preserves quota state across a simulated Rune reload", async () => {
    const entries = [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 64 }];
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => rpcOutput({ entries, text: "" }));
    harness.sessions.routed = { id: "s9", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s9", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    expect(harness.storeMemory("agy-quota-state-v1")).toEqual({
      quotaSessionId: "s9",
      quotaServerKey: "",
      quotaEntries: entries,
      quotaUpdatedAt: NOW,
      block: { kind: "cooldown", untilMs: NOW + 45000, message: "Antigravity cooldown active." },
      alert: "Antigravity cooldown active.",
    });

    harness.dispose();
    harness.boot();
    await flushMicrotasks();

    const pillComp = harness.composerPills.at(-1);
    const pill = pillComp.show({ sessionId: "s9" });
    expect(pill).not.toBeNull();
    expect(pill.label).toBe("AGY paused · 45s");
    const restoredMenu = pillComp.renderMenu(harness.view, { sessionId: "s9" });
    const restoredAlert = findByKey(restoredMenu, "agy-pill-row-alert");
    expect(collectNodes(restoredAlert).filter((n) => n.type === "text").map((n) => n.props.text)).toContain("Antigravity cooldown active.");
    expect(collectNodes(restoredAlert).find((n) => n.type === "badge")?.props.text).toBe("paused · 45s");
    expect(collectNodes(restoredMenu).some((n) => n.props?.key === "agy-pill-row-bucket-0")).toBe(true);

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    expect(harness.storeMemory("agy-quota-state-v1").quotaUpdatedAt).toBe(NOW);
  });

  test("switching servers clears prior quota/block/alert state and drops in-flight RPC responses from the old server", async () => {
    const harness = createRuneHarness({ serverKey: "server-a" });
    const pendingQuota: Array<(value: any) => void> = [];
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return rpcOutput({
          entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
          text: "",
        });
      }
      return new Promise<any>((resolve) => {
        pendingQuota.push(resolve);
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");

    const getSettingsCallsBefore = harness.rpcCalls.filter((call) => call.method === "getSettings").length;
    harness.switchServer("server-b");
    await flushMicrotasks();

    expect(harness.rpcCalls.filter((call) => call.method === "getSettings").length).toBeGreaterThan(getSettingsCallsBefore);
    expect(pendingQuota).toHaveLength(2);
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "server-b",
      quotaEntries: [],
      block: { kind: "none" },
      alert: "",
    });
    expect(collectNodes(pill.renderMenu(harness.view, { sessionId: "s2" })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);

    pendingQuota[0](rpcOutput({
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 11 }],
      text: "",
    }));
    await flushMicrotasks();

    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY …");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "server-b",
      quotaEntries: [],
      block: { kind: "none" },
      alert: "",
    });

    pendingQuota[1](rpcOutput({
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 33 }],
      text: "",
    }));
    await flushMicrotasks();

    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 33%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaSessionId: "s2",
      quotaServerKey: "server-b",
      quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 33 }],
      block: { kind: "none" },
      alert: "",
    });

    harness.dispose();
    expect(harness.disconnected).toContain("servers-changed");
  });

  test("Sessions.RoutedChanged clears prior server state when Servers.Current changed without Servers.Changed", async () => {
    const harness = createRuneHarness({ serverKey: "server-a" });
    const pendingQuota: Array<(value: any) => void> = [];
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return rpcOutput({
          entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
          text: "",
        });
      }
      return new Promise<any>((resolve) => {
        pendingQuota.push(resolve);
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "server-a",
      quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
      block: { kind: "cooldown", untilMs: NOW + 45000, message: "Antigravity cooldown active." },
      alert: "Antigravity cooldown active.",
    });

    const getSettingsCallsBefore = harness.rpcCalls.filter((call) => call.method === "getSettings").length;
    harness.setServerKeyWithoutChanged("server-b");
    await flushMicrotasks();

    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");
    expect(harness.rpcCalls.filter((call) => call.method === "getSettings").length).toBe(getSettingsCallsBefore);
    expect(pendingQuota).toHaveLength(0);

    harness.emitRoutedChanged();
    await flushMicrotasks();

    expect(harness.rpcCalls.filter((call) => call.method === "getSettings").length).toBeGreaterThan(getSettingsCallsBefore);
    expect(pendingQuota).toHaveLength(1);
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "server-b",
      quotaEntries: [],
      block: { kind: "none" },
      alert: "",
    });
    expect(collectNodes(pill.renderMenu(harness.view, { sessionId: "s2" })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);

    pendingQuota[0](rpcOutput({
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 33 }],
      text: "",
    }));
    await flushMicrotasks();

    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 33%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaSessionId: "s2",
      quotaServerKey: "server-b",
      quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 33 }],
      block: { kind: "none" },
      alert: "",
    });

    harness.dispose();
  });

  test("inactive origin server (Servers.Current returns null) rejects in-flight results and ignores rpc events, badges, and pill", async () => {
    const harness = createRuneHarness({ hostServices: true, serverKey: "srv-a" });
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
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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

    pendingSettings[0](rpcOutput(settingsPayload({ effective: { gui: { quotaPill: false } } })));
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

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "claude", label: "Claude", percentRemaining: 10 }],
      updatedAt: NOW + 5000,
    });
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: false } } }));
    harness.emitModelsChanged();

    expect(harness.storeMemory("agy-quota-state-v1")).toEqual(memoryBefore);
    expect(harness.modelBadgesCalls).toHaveLength(badgesBefore);
    expect(harness.toasts).toHaveLength(toastsBefore);
    expect(pill.show({ sessionId: "s2" })).toBeNull();

    harness.dispose();
  });

  test("server switch to an inactive origin clears state without loading settings, and switching back reloads cleanly", async () => {
    const harness = createRuneHarness({ hostServices: true, serverKey: "srv-a" });
    let settingsCalls = 0;
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => {
      settingsCalls += 1;
      return rpcOutput(settingsPayload());
    });
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
        text: "",
      });
    });
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    expect(settingsCalls).toBe(1);
    expect(quotaCalls).toBe(1);

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");

    const badgesBeforeInactive = harness.modelBadgesCalls.length;
    harness.switchServer(null as any);
    await flushMicrotasks();

    expect(settingsCalls).toBe(1);
    expect(quotaCalls).toBe(1);
    expect(pill.show({ sessionId: "s2" })).toBeNull();
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "",
      quotaEntries: [],
      block: { kind: "none" },
      alert: "",
    });
    harness.emitModelsChanged();
    expect(harness.modelBadgesCalls).toHaveLength(badgesBeforeInactive);

    harness.switchServer("srv-a");
    await flushMicrotasks();

    expect(settingsCalls).toBe(2);
    expect(quotaCalls).toBe(2);
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "srv-a",
      quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
      block: { kind: "none" },
      alert: "",
    });

    harness.dispose();
  });

  test("rpc events from another server are ignored while matching serverId events update state", async () => {
    const harness = createRuneHarness({ serverKey: "server-a" });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
        text: "",
      }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const pill = harness.composerPills[0];
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");

    harness.emit(
      "rpc.agy-client.quota_updated",
      { entries: [{ name: "claude", label: "Claude", percentRemaining: 10 }], updatedAt: NOW + 5000 },
      "server-b",
    );
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 82%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "server-a",
      quotaEntries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
    });

    harness.emit(
      "rpc.agy-client.quota_updated",
      { entries: [{ name: "claude", label: "Claude", percentRemaining: 10 }], updatedAt: NOW + 5000 },
      "server-a",
    );
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 10%");
    expect(harness.storeMemory("agy-quota-state-v1")).toMatchObject({
      quotaServerKey: "server-a",
      quotaEntries: [{ name: "claude", label: "Claude", percentRemaining: 10 }],
    });

    harness.emit(
      "rpc.agy-client.state_changed",
      { kind: "cooldown", untilMs: NOW + 45000, message: "Antigravity cooldown active." },
      "server-b",
    );
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 10%");
    expect(collectNodes(pill.renderMenu(harness.view, { sessionId: "s2" })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(false);

    harness.emit(
      "rpc.agy-client.state_changed",
      { kind: "cooldown", untilMs: NOW + 45000, message: "Antigravity cooldown active." },
      "server-a",
    );
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY paused · 45s");
    expect(collectNodes(pill.renderMenu(harness.view, { sessionId: "s2" })).some((node) => node.props?.key === "agy-pill-row-alert")).toBe(true);

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: false } } }), "server-b");
    expect(pill.show({ sessionId: "s2" })).not.toBeNull();

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: false } } }), "server-a");
    expect(pill.show({ sessionId: "s2" })).toBeNull();

    harness.dispose();
  });

  test("ctx.Disposing cancels task handles and disconnects all subscriptions", async () => {
    const harness = await bootWithSettings();
    expect(harness.taskHandles).toHaveLength(2);
    expect(harness.taskWaits).toEqual([300]);

    harness.dispose();

    expect(harness.taskHandles.every((handle) => handle.cancelled)).toBe(true);
    expect(harness.disconnected).toEqual([
      "rpc.agy-client.",
      "connected",
      "routed-changed",
      "session-changed",
    ]);

    const fires = harness.signalFires();
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: false } } }));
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
    firstHandle.cancel = () => {
      throw new Error("cancel failed");
    };
    secondHandle.cancel = () => {
      secondCancelled = true;
    };
    expect(() => throwingHarness.dispose()).not.toThrow();
    expect(secondCancelled).toBe(true);
    expect(throwingHarness.disconnected).toEqual(expect.arrayContaining(["routed-changed", "session-changed"]));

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
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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

    const providerSwitch = createRuneHarness();
    providerSwitch.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    providerSwitch.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    providerSwitch.sessions.routed = { id: "s1", providerId: "opencode", modelId: "gpt-5", directory: "C:\\ws" };
    providerSwitch.sessions.byId.set("s1", providerSwitch.sessions.routed);
    providerSwitch.boot();
    await flushMicrotasks();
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
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "raw quota text" }),
    );
    harness.sessions.routed = { id: "s1", providerId: "opencode", modelId: "gpt-5", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    expect(quotaCalls()).toBe(0);

    harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(quotaCalls()).toBe(1);
    expect(harness.dialogOpens.at(-1)?.id).toBe("quota");
  });


  test("every rendered settingsRow includes a non-empty string id", async () => {
    const harness = createRuneHarness();
    harness.rpcHandlers.set("getSettings", async () =>
      rpcOutput(
        settingsPayload({
          availableMcpServers: [
            {
              name: "fs",
              type: "local",
              status: "connected",
              codeModeEligible: true,
              forwardEligible: true,
              disabled: false,
              codemode: true,
            },
          ],
          legacyOptionsNotice: "legacy options ignored",
          requiresRefresh: true,
        }),
      ),
    );
    harness.rpcHandlers.set("updateSettings", async () => {
      throw { type: "settings_error", data: { code: "storage_failed", message: "Settings storage is unavailable." } };
    });
    harness.boot();
    await flushMicrotasks();
    const page = harness.settingsPages[0];
    findByKey(page.render(harness.view), "agy-gui-quota-pill-select").props.onChange({ value: "off" });
    await flushMicrotasks();

    const renderedRows = () =>
      collectNodes(page.render(harness.view)).filter((node) => node.type === "settingsRow");
    const rows = renderedRows();
    expect(rows.map((row) => row.props.key)).toEqual(
      expect.arrayContaining(["agy-notice-legacy", "agy-notice-error", "agy-mcp-codeMode-fs", "agy-mcp-mcpForward-fs"]),
    );
    expect(rows.every((row) => typeof row.props.id === "string" && row.props.id.length > 0)).toBe(true);
    expect(rows.map((row) => row.props.id)).toEqual(expect.arrayContaining(["agy-notice-legacy", "agy-notice-error"]));

    const refreshHarness = await bootWithSettings();
    refreshHarness.emit("rpc.agy-client.settings_changed", settingsPayload({ requiresRefresh: true }));
    const refreshRows = collectNodes(refreshHarness.settingsPages[0].render(refreshHarness.view)).filter(
      (node) => node.type === "settingsRow",
    );
    expect(refreshRows.map((row) => row.props.key)).toContain("agy-notice-refresh");
    expect(refreshRows.find((row) => row.props.key === "agy-notice-refresh")?.props.id).toBe("agy-notice-refresh");

    const emptyHarness = await bootWithSettings();
    const emptyRows = collectNodes(emptyHarness.settingsPages[0].render(emptyHarness.view)).filter(
      (node) => node.type === "settingsRow",
    );
    expect(emptyRows.map((row) => row.props.key)).toContain("agy-mcp-forward-empty");
    expect(emptyRows.find((row) => row.props.key === "agy-mcp-forward-empty")?.props.id).toBe("agy-mcp-forward-empty");
  });

  test("settings page renders duplicate connections notice and clears it while keeping refresh notice", async () => {
    const notice = "  Duplicate Antigravity accounts detected; using the first.  ";
    const harness = await bootWithSettings({ duplicateConnectionsNotice: notice });
    const page = harness.settingsPages[0];
    const rowsWithKey = (key: string) =>
      collectNodes(page.render(harness.view)).filter(
        (node) => node.type === "settingsRow" && node.props.key === key,
      );

    const duplicateRow = findByKey(page.render(harness.view), "agy-notice-duplicate-connections");
    expect(duplicateRow.props).toMatchObject({
      id: "agy-notice-duplicate-connections",
      title: "Duplicate Antigravity accounts",
      description: "Duplicate Antigravity accounts detected; using the first.",
    });

    harness.emit(
      "rpc.agy-client.settings_changed",
      settingsPayload({ requiresRefresh: true, duplicateConnectionsNotice: notice }),
    );
    await flushMicrotasks();
    expect(rowsWithKey("agy-notice-refresh")).toHaveLength(1);

    harness.emit(
      "rpc.agy-client.settings_changed",
      settingsPayload({ requiresRefresh: false, changedKeys: [], duplicateConnectionsNotice: undefined }),
    );
    await flushMicrotasks();
    expect(rowsWithKey("agy-notice-duplicate-connections")).toHaveLength(0);
    expect(rowsWithKey("agy-notice-refresh")).toHaveLength(1);
  });


  test("Models.SetBadges publishes once per signature and clears on reset, server switch, and quotaPill disable", async () => {
    let quotaEntries: any[] = [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }];
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => rpcOutput({ entries: quotaEntries, text: "" }));
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    expect(harness.modelBadgesCalls).toEqual([
      [{ providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "82%", critical: false }],
    ]);

    harness.emitModelsChanged();
    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
      updatedAt: NOW + 1000,
    });
    expect(harness.modelBadgesCalls).toHaveLength(1);

    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 40 }],
      updatedAt: NOW + 2000,
    });
    expect(harness.modelBadgesCalls.at(-1)).toEqual([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "40%", critical: false },
    ]);
    expect(harness.modelBadgesCalls).toHaveLength(2);
    quotaEntries = [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 40 }];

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

    harness.emit("rpc.agy-client.quota_updated", {
      entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 55 }],
      updatedAt: NOW + 3000,
    });
    expect(harness.modelBadgesCalls.at(-1)).toEqual([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "55%", critical: false },
    ]);

    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: false } } }));
    expect(harness.modelBadgesCalls.at(-1)).toEqual([]);
    expect(harness.composerPills[0].show({ sessionId: "s2" })).toBeNull();

    harness.dispose();
    expect(harness.disconnected).toContain("models-changed");
    expect(harness.disconnected).toContain("app-visibility");
  });

  test("App.VisibilityChanged pauses poll ticks while hidden and refreshes once on show, gated by Server.IsLive", async () => {
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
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
    const harness = createRuneHarness({
      hostServices: true,
      serverKey: "server-a",
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        {
          id: "opencode-agy-client",
          source: { type: "package", target: "opencode-agy-client", version: "9.9.9", outdated: true },
        },
      ],
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
    expect(harness.notifications).toEqual([]);

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 45000,
      message: "Antigravity cooldown active.",
    });
    expect(harness.notifications).toEqual([
      {
        id: "agy-client.block.server-a.cooldown",
        title: "Antigravity paused",
        body: "Antigravity quota is paused during cooldown.",
        sessionId: "s2",
        server: "server-a",
      },
    ]);
    expect("variant" in harness.notifications[0]).toBe(false);
    expect("sound" in harness.notifications[0]).toBe(false);

    harness.emit("rpc.agy-client.state_changed", {
      kind: "cooldown",
      untilMs: NOW + 30000,
      message: "Antigravity cooldown active.",
    });
    expect(harness.notifications).toHaveLength(1);

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    await flushMicrotasks();
    expect(harness.notifications.at(-1)).toEqual({
      id: "agy-client.block.server-a.none",
      title: "Antigravity resumed",
      body: "Antigravity quota checks are active again.",
      sessionId: "s2",
      server: "server-a",
    });

    harness.emit("rpc.agy-client.state_changed", {
      kind: "tos_disabled",
      message: "Antigravity access is disabled on this account for a Terms of Service violation.",
    });
    expect(harness.notifications.at(-1)).toEqual({
      id: "agy-client.block.server-a.tos_disabled",
      title: "Antigravity paused",
      body: "Google disabled Antigravity on this account for a Terms of Service violation.",
      sessionId: "s2",
      server: "server-a",
      variant: "error",
    });
    expect("sound" in harness.notifications.at(-1)).toBe(false);

    harness.emit("rpc.agy-client.state_changed", { kind: "none" });
    await flushMicrotasks();
    const autoCheck = (harness.taskHandles as any[]).find((handle: any) => typeof handle.run === "function" && handle.seconds === 1.5) as any;
    expect(autoCheck).toBeDefined();
    autoCheck.run();
    await flushMicrotasks();
    expect(harness.notifications.at(-1)).toEqual({
      id: "agy-client.update.9.9.9",
      title: "Antigravity Update Available",
      body: "Update available for Antigravity plugin (current: 9.9.9).",
      sessionId: "s2",
      server: "server-a",
    });
    expect("sound" in harness.notifications.at(-1)).toBe(false);
  });

  test("Notifications.Notify omits stale state.quotaServerKey when currentServerKey() is empty", async () => {
    const harness = createRuneHarness({
      hostServices: true,
      serverKey: "server-a",
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        {
          id: "opencode-agy-client",
          source: { type: "package", target: "opencode-agy-client", version: "9.9.9", outdated: true },
        },
      ],
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    expect(harness.storeMemory("agy-quota-state-v1").quotaServerKey).toBe("server-a");
    expect(harness.notifications).toEqual([]);

    harness.setServerKeyWithoutChanged("");
    const autoCheck = (harness.taskHandles as any[]).find((handle: any) => typeof handle.run === "function" && handle.seconds === 1.5) as any;
    expect(autoCheck).toBeDefined();
    autoCheck.run();
    await flushMicrotasks();

    expect(harness.notifications).toEqual([
      {
        id: "agy-client.update.9.9.9",
        title: "Antigravity Update Available",
        body: "Update available for Antigravity plugin (current: 9.9.9).",
        sessionId: "s2",
      },
    ]);
    expect("server" in harness.notifications[0]).toBe(false);
    expect(harness.storeMemory("agy-quota-state-v1").quotaServerKey).toBe("server-a");
  });


  test("Rune pill uses I18n Date and Number formatters when present and manual formatting otherwise", async () => {
    const day = 24 * 60 * 60 * 1000;
    const resetMs = NOW + 2 * day;
    const entries = [{ name: "gemini-weekly", label: "Gemini Weekly", percentRemaining: 82, resetTimeIso: new Date(resetMs).toISOString() }];

    const harness = createRuneHarness({
      hostServices: true,
      serverKey: "server-a",
      i18nDate: (ms: number, style: string) => `DATE:${style}:${ms}`,
      i18nNumber: (value: number, format?: any) => (format?.style === "percent" ? `PCT:${value}` : String(value)),
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => rpcOutput({ entries, text: "" }));
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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

    const fallbackHarness = createRuneHarness();
    fallbackHarness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    fallbackHarness.rpcHandlers.set("quota", async () => rpcOutput({ entries, text: "" }));
    fallbackHarness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    fallbackHarness.sessions.byId.set("s2", fallbackHarness.sessions.routed);
    fallbackHarness.boot();
    await flushMicrotasks();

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
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({
        entries: [
          { name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 },
          { name: "claude-sonnet", label: "Claude Sonnet", percentRemaining: 70 },
        ],
        text: "",
      }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

    const quotaCalls = () => harness.rpcCalls.filter((call) => call.method === "quota").length;
    expect(quotaCalls()).toBe(1);
    expect(harness.modelBadgesCalls).toEqual([
      [{ providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "82%", critical: false }],
    ]);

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
    expect(harness.modelBadgesCalls.at(-1)).toEqual([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", label: "82%", critical: false },
      { providerId: PROVIDER_ID, modelId: "claude-sonnet-4", label: "70%", critical: false },
    ]);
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
    const harness = createRuneHarness({
      hostServices: true,
      serverKey: "server-a",
      localeId: "en",
      themeId: "default",
      themeDark: false,
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () =>
      rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }], text: "" }),
    );
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    const harness = createRuneHarness({
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        {
          id: "opencode-agy-client",
          source: { type: "package", target: "opencode-agy-client", version: "9.9.9", outdated: true },
        },
      ],
    });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.boot();
    await flushMicrotasks();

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

    expect(item.show()).toEqual({
      label: "Update Antigravity",
      title: "Install available opencode-agy-client update",
      busy: false,
    });
    expect(contribution.refreshCount).toBe(3);
    expect(harness.signalFires() - firesBefore).toBe(3);

    expect(harness.toastShows).toHaveLength(1);
    harness.toastShows[0].spec.actions[0].run();
    expect(item.show()).toEqual({
      label: "Updating Antigravity...",
      title: "Updating opencode-agy-client",
      busy: true,
    });
    await flushMicrotasks();
    expect(item.show()).toBeUndefined();
    expect(harness.requestCalls.map((call) => call.path)).toEqual([
      "/api/plugin",
      "/api/plugin/check",
      "/api/plugin/update",
    ]);

    const refreshesBeforeRun = contribution.refreshCount;
    item.run();
    await flushMicrotasks();
    expect(harness.requestCalls.map((call) => call.path)).toEqual([
      "/api/plugin",
      "/api/plugin/check",
      "/api/plugin/update",
      "/api/plugin",
      "/api/plugin/check",
      "/api/plugin/update",
    ]);
    expect(harness.confirmCalls).toHaveLength(1);
    expect(item.show()).toBeUndefined();
    expect(contribution.refreshCount).toBeGreaterThan(refreshesBeforeRun);
  });

  test("same-server RoutedChanged and VisibilityChanged skip redundant quota RPCs within 60 s and refresh when stale or on server switch", async () => {
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-1" });
    harness.sessions.routed = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-4-neon", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({
        entries: [{ name: "gemini-4-neon", label: "Gemini 4 Neon", percentRemaining: 80 }],
        text: "",
      });
    });
    harness.boot();
    await flushMicrotasks();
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
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a", localeId: "en", themeId: "default", themeDark: false });
    const pendingQuotas: Array<(value: any) => void> = [];
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", () => new Promise((resolve) => { pendingQuotas.push(resolve); }));
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    expect(texts(treeAfterPort)).toContain("Enter a whole number from 1 to 65535, or leave empty for automatic.");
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
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    const pending: Array<{ resolve: (value: any) => void; reject: (err: any) => void }> = [];
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", () => new Promise<any>((resolve, reject) => { pending.push({ resolve, reject }); }));
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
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
    expect(rowTexts()).toContain("refreshing…");

    pending[0]!.resolve(rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 60 }], text: "" }));
    await flushMicrotasks();
    expect(pill.show({ sessionId: "s2" }).label).toBe("AGY 60%");
    expect(rowTexts()).toContain("updated");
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
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => rpcOutput({
      entries: [
        { name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 },
        { name: "claude-sonnet", label: "Claude Sonnet", percentRemaining: 70 },
      ],
      text: "",
    }));
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    const pending: Array<(value: any) => void> = [];
    harness.setModels([
      { providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", free: false, paid: false },
    ]);
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", () => new Promise((resolve) => { pending.push(resolve); }));
    harness.sessions.routed = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    const session2 = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", session2);
    harness.boot();
    await flushMicrotasks();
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

  test("background refreshQuota skips rpc.quota when gui.quotaPill is false while manual Show quota still fetches", async () => {
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload({ effective: { gui: { quotaPill: false } } })));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 77 }],
        text: "raw quota",
      });
    });
    harness.sessions.routed = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
    const afterBoot = quotaCalls;

    harness.setNow(NOW + 65_000);
    harness.emitRoutedChanged();
    harness.emitVisibility(false);
    harness.emitVisibility(true);
    harness.emitPickerChanged("model");
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(afterBoot);

    // Manual quota command still fetches when gui.quotaPill is false.
    await harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(quotaCalls).toBe(afterBoot + 1);
    expect(harness.dialogOpens.at(-1)?.id).toBe("quota");

    // Re-enabling quotaPill resumes background polling.
    harness.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { gui: { quotaPill: true } } }));
    harness.setNow(NOW + 130_000);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(afterBoot + 2);
  });

  test("background refreshQuota waits for the first snapshot and manual quota still fetches while the pill is off", async () => {
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    let quotaCalls = 0;
    let resolveSettings: ((value: any) => void) | undefined;
    harness.rpcHandlers.set("getSettings", () => new Promise((resolve) => { resolveSettings = resolve; }));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({ entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 77 }], text: "raw quota" });
    });
    harness.sessions.routed = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
    expect(quotaCalls).toBe(0);

    harness.emitPickerChanged("model");
    await flushMicrotasks();
    expect(quotaCalls).toBe(0);

    resolveSettings!(rpcOutput(settingsPayload({ effective: { gui: { quotaPill: false } } })));
    await flushMicrotasks();
    expect(quotaCalls).toBe(0);

    await harness.commands.find((command) => command.id === "quota").run();
    await flushMicrotasks();
    expect(quotaCalls).toBe(1);
    expect(harness.dialogOpens.at(-1)?.id).toBe("quota");
  });

  test("applyQuota persists quota memory exactly once per quota update", async () => {
    const harness = await bootWithSettings();
    harness.sessions.routed = { id: "s2", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s2", harness.sessions.routed);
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
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => rpcOutput({ entries: [], text: "" }));
    harness.sessions.routed = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload({ effective: { gui: { quotaPill: "always" } } })));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({
        entries: [
          { name: "gemini-3-pro", label: "Gemini 3 Pro", percentRemaining: 84 },
          { name: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", percentRemaining: 29 },
        ],
        text: "raw quota",
      });
    });
    harness.sessions.routed = { id: "s-other", providerId: "google-ai-plan", modelId: "gemini-3-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s-other", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();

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
    harness.emit(
      "rpc.agy-client.state_changed",
      { kind: "cooldown", untilMs: NOW + 190_000, message: "Antigravity cooldown active." },
      "server-a",
    );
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
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
        text: "",
      });
    });
    harness.sessions.routed = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
    expect(quotaCalls).toBe(1);
    expect(harness.taskWaits).toEqual([300]);

    // Active cooldown expiring in 65s: next wait is ~66s, no refresh while blocked.
    harness.emit(
      "rpc.agy-client.state_changed",
      { kind: "cooldown", untilMs: NOW + 65_000, message: "Antigravity cooldown active." },
      "server-a",
    );
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(1);
    expect(harness.taskWaits).toEqual([300, 66]);

    // After expiry the poll fires refreshQuota(false) and returns to the 300s interval.
    harness.setNow(NOW + 66_000);
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(2);
    expect(harness.taskWaits).toEqual([300, 66, 300]);

    // Long block (6h) keeps the 300s interval and suppresses refresh.
    harness.emit(
      "rpc.agy-client.state_changed",
      { kind: "cooldown", untilMs: NOW + 66_000 + 6 * 60 * 60 * 1000, message: "Antigravity cooldown active." },
      "server-a",
    );
    await harness.advancePoll();
    await flushMicrotasks();
    expect(quotaCalls).toBe(2);
    expect(harness.taskWaits).toEqual([300, 66, 300, 300]);

    harness.dispose();
  });

  test("duplicate RoutedChanged on an unchanged route or active same-session flight skips duplicate quota signals and RPCs", async () => {
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    const pending: Array<(value: any) => void> = [];
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", () => {
      quotaCalls += 1;
      return new Promise((resolve) => pending.push(resolve));
    });
    harness.sessions.routed = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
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
    const harness = createRuneHarness({ hostServices: true, serverKey: "server-a" });
    let quotaCalls = 0;
    harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    harness.rpcHandlers.set("quota", async () => {
      quotaCalls += 1;
      return rpcOutput({
        entries: [{ name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", percentRemaining: 82 }],
        text: "",
      });
    });
    harness.sessions.routed = { id: "s1", providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\ws" };
    harness.sessions.byId.set("s1", harness.sessions.routed);
    harness.boot();
    await flushMicrotasks();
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
});
