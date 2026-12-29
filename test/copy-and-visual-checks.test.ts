import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  buildSettingsDriftPairs,
  evaluateCopyItem,
  evaluateDriftPair,
  extractCodeStrings,
  extractPluginTomlStrings,
  extractSettingsControlRows,
  isVersionAtLeast,
  packCopyBatches,
  packDriftBatches,
  parseChangedLinesByFile,
  parseSemver,
  preflightGeminiApi,
  shouldCheckSettingsDrift,
} from "../scripts/check-copy.mjs";
import {
  buildVerifyRuneArgs,
  evaluateVisualDecision,
  parseVerifyRuneOutput,
  parseVisualArgs,
} from "../scripts/check-rune-visual.mjs";

const repoRoot = path.resolve(import.meta.dir, "..");
const spec = JSON.parse(readFileSync(path.join(repoRoot, "scripts/rune-visual-checks.json"), "utf8"));

const makeDriftPair = (overrides: Record<string, unknown> = {}) => ({
  id: "agy-test",
  tuiFile: "src/tui-helpers.ts",
  tuiLine: 10,
  tuiTitle: "Title",
  tuiDescription: "Desc",
  tomlFile: "src/rune/plugin.toml",
  tomlLine: 20,
  tomlTitle: "Title",
  tomlDescription: "Desc",
  missingInToml: false,
  ...overrides,
});

const fakeGeminiExec = (responses: Record<string, string>) => (_cmd: string, args: string[]) => {
  if (args[0] in responses) return responses[args[0]];
  throw new Error("unexpected");
};

const noul = (noul: number, confidence: number) => ({ type: "noul" as const, noul, confidence });
const score = (score: number, confidence: number) => ({ type: "score" as const, score, confidence });

describe("check-copy string extraction and diff parsing", () => {
  test("excludes generated src/rune/helpers.js even if passed directly", () => {
    const items = extractCodeStrings('const msg = "Show the Antigravity quota pill.";', "src/rune/helpers.js");
    expect(items).toEqual([]);
  });

  test("extracts UI strings with file:line while skipping imports, keywords, paths, and URLs", () => {
    const sample = [
      'import { helper } from "./other.js";',
      'const url = "https://example.com/some/path";',
      'const bin = "/opt/homebrew/bin/agy";',
      'const row = { id: "agy-test", title: "Desktop quota pill", description: "Show the quota pill above input.", keywords: "internal raw keywords ignored" };',
      'const msg = `Quota bridge port set to ${port}.`;',
      "export function View() { return <text>Press enter to confirm</text>; }",
    ].join("\n");

    const items = extractCodeStrings(sample, "src/tui.tsx");
    expect(items).toEqual([
      { file: "src/tui.tsx", line: 4, text: "Desktop quota pill" },
      { file: "src/tui.tsx", line: 4, text: "Show the quota pill above input." },
      { file: "src/tui.tsx", line: 5, text: "Quota bridge port set to {…}." },
      { file: "src/tui.tsx", line: 6, text: "Press enter to confirm" },
    ]);
  });

  test("extracts plugin.toml titles and descriptions while skipping keywords and metadata", () => {
    const toml = [
      'id = "opencode-agy-client"',
      'description = "Antigravity settings, quota pill, and commands"',
      "",
      "[[settings_search]]",
      'id = "agy-gui-quota-pill"',
      'page = "antigravity"',
      'title = "Desktop quota pill"',
      'description = "Show the Antigravity quota pill above the input box"',
      'keywords = "antigravity agy gui desktop quota pill"',
    ].join("\n");

    const items = extractPluginTomlStrings(toml);
    expect(items).toEqual([
      { file: "src/rune/plugin.toml", line: 2, text: "Antigravity settings, quota pill, and commands", kind: "toml.description" },
      { file: "src/rune/plugin.toml", line: 7, text: "Desktop quota pill", kind: "toml.settings_search.title" },
      { file: "src/rune/plugin.toml", line: 8, text: "Show the Antigravity quota pill above the input box", kind: "toml.settings_search.description" },
    ]);
  });

  test("parses git diff -U0 hunks for single-line edits, multi-line additions, and pure deletions", () => {
    const diff = [
      "diff --git a/src/tui.tsx b/src/tui.tsx",
      "--- a/src/tui.tsx",
      "+++ b/src/tui.tsx",
      "@@ -10 +10 @@",
      "-old",
      "+new",
      "@@ -25,2 +25,0 @@",
      "-deleted 1",
      "-deleted 2",
      "@@ -40,0 +38,3 @@",
      "+added 38",
      "+added 39",
      "+added 40",
    ].join("\n");

    const map = parseChangedLinesByFile(diff);
    expect([...(map.get("src/tui.tsx") ?? [])]).toEqual([10, 38, 39, 40]);
  });

  test("packs copy and drift items into fixed-shape question batches", () => {
    const items = [
      { file: "src/tui.tsx", line: 1, text: "First string." },
      { file: "src/tui.tsx", line: 2, text: "Second string." },
      { file: "src/tui.tsx", line: 3, text: "Third string." },
    ];
    const batches = packCopyBatches(items);
    expect(batches).toHaveLength(1);
    expect(batches[0].slots).toBe(30);
    expect(Object.keys(batches[0].body.questions)).toHaveLength(60);
    expect(batches[0].body.model).toBe("gemini-decision-2");
    expect(batches[0].body.questions.jargon_01.type).toBe("noul");
    expect(batches[0].body.questions.clarity_30.type).toBe("score");
    expect(batches[0].stdinText.trim().split("\n")).toHaveLength(30);
    expect(batches[0].stdinText).toContain("4. [unused slot]");

    const driftBatches = packDriftBatches([makeDriftPair()]);
    expect(driftBatches).toHaveLength(1);
    expect(Object.keys(driftBatches[0].body.questions)).toHaveLength(16);
    expect(driftBatches[0].stdinText.trim().split("\n")).toHaveLength(16);
  });
});

describe("check-copy threshold and confidence gating", () => {
  const item = { file: "src/tui.tsx", line: 12, text: "Sample message." };

  test("passes cleanly when jargon < 0.5, clarity >= 1.5, and confidence >= 0.7", () => {
    const res = evaluateCopyItem(item, noul(0.49, 0.7), score(1.5, 0.7));
    expect(res.failed).toBe(false);
    expect(res.uncertain).toBe(false);
    expect(res.shouldPrint).toBe(false);
  });

  test("fails high-confidence jargon >= 0.5 or clarity < 1.5", () => {
    const jargonFail = evaluateCopyItem(item, noul(0.5, 0.7), score(1.8, 0.9));
    expect(jargonFail.jargonFlag).toBe(true);
    expect(jargonFail.failed).toBe(true);
    expect(jargonFail.shouldPrint).toBe(true);

    const clarityFail = evaluateCopyItem(item, noul(0.1, 0.95), score(1.49, 0.7));
    expect(clarityFail.clarityFlag).toBe(true);
    expect(clarityFail.failed).toBe(true);
    expect(clarityFail.shouldPrint).toBe(true);
  });

  test("prints low-confidence items without counting them as high-confidence failures", () => {
    const uncertain = evaluateCopyItem(item, noul(0.6, 0.69), score(1.2, 0.69));
    expect(uncertain.uncertain).toBe(true);
    expect(uncertain.shouldPrint).toBe(true);
    expect(uncertain.failed).toBe(false);
  });

  test("gates drift pairs with >= 0.5 and confidence >= 0.7", () => {
    const pair = makeDriftPair({ id: "agy-x", tuiLine: 1, tuiTitle: "A", tuiDescription: "B", tomlLine: 2, tomlTitle: "C", tomlDescription: "D" });
    expect(evaluateDriftPair(pair, noul(0.5, 0.7)).failed).toBe(true);
    const lowConf = evaluateDriftPair(pair, noul(0.75, 0.65));
    expect(lowConf.uncertain).toBe(true);
    expect(lowConf.shouldPrint).toBe(true);
    expect(lowConf.failed).toBe(false);
  });
});

describe("gemini-api preflight checks", () => {
  test("validates semver >= 0.8.0", () => {
    expect(parseSemver("gemini-api 0.8.0\n")).toEqual([0, 8, 0]);
    expect(isVersionAtLeast([0, 8, 0])).toBe(true);
    expect(isVersionAtLeast([0, 8, 1])).toBe(true);
    expect(isVersionAtLeast([1, 0, 0])).toBe(true);
    expect(isVersionAtLeast([0, 7, 9])).toBe(false);
  });

  test("preflight passes with keyring auth and rejects < 0.8.0 or unset auth", () => {
    const ok = preflightGeminiApi(
      fakeGeminiExec({
        "--version": "gemini-api 0.8.0\n",
        "decide": "Usage: gemini-api decide\n",
        "whoami": JSON.stringify({
          credentials: { "api-key": { source: "keyring", value: "AI******iw" }, "access-token": { source: "unset", value: "(not set)" } },
        }),
      }),
    );
    expect(ok).toEqual({ version: "0.8.0", authSource: "api-key:keyring" });

    expect(() => preflightGeminiApi(fakeGeminiExec({ "--version": "gemini-api 0.7.5\n" }))).toThrow(/0\.8\.0/);

    expect(() =>
      preflightGeminiApi(
        fakeGeminiExec({
          "--version": "gemini-api 0.8.0\n",
          "decide": "Usage",
          "whoami": JSON.stringify({ credentials: { "api-key": { source: "unset" }, "access-token": { source: "unset" } } }),
        }),
      ),
    ).toThrow(/no active credentials/i);
  });
});

describe("check-rune-visual spec, argument forwarding, and gates", () => {
  test("ships schema-clean fixed visual spec", () => {
    expect(spec.model).toBe("gemini-decision-2");
    expect(spec.input).toBeUndefined();
    expect(Object.keys(spec.questions)).toEqual([
      "no_overlap_or_clipping",
      "clean_layout_render",
      "contrast_and_legibility",
      "popover_visible",
      "popover_updated_timestamp",
      "popover_pace_footer_separation",
    ]);
    expect(spec.questions.contrast_and_legibility.type).toBe("score");
    expect(spec.questions.contrast_and_legibility.criteria).toHaveLength(3);
  });

  test("forwards required and optional pass-through flags to verify-rune-gui.ps1", () => {
    const opts = parseVisualArgs(
      ["-ServerUrl", "http://127.0.0.1:18499", "-Scene", "session", "-Realtime", "-At", "2.0", "-Script", "C:\\temp\\popover.json", "-Surface", "popover", "-SkipServiceStatus"],
      { USERPROFILE: "C:\\Users\\tester", TEMP: "C:\\Temp" },
      "D:\\repo",
    );
    const args = buildVerifyRuneArgs(opts);
    expect(args.slice(0, 9)).toEqual([
      "-NoProfile",
      "-File",
      path.join("C:\\Users\\tester", ".config", "opencode", "skills", "opencode-desktop", "scripts", "verify-rune-gui.ps1"),
      "-PluginDir",
      path.join("D:\\repo", "src", "rune"),
      "-IncludePluginIndex",
      "-ExpectPlugin",
      "opencode-agy-client",
      "-ScreenshotPath",
    ]);
    expect(path.dirname(args[9])).toBe(path.join("C:\\Temp", "opencode"));
    expect(path.basename(args[9])).toMatch(/^agy-rune-visual-\d+-\d+-\d+\.png$/);
    expect(args.slice(10)).toEqual([
      "-ServerUrl",
      "http://127.0.0.1:18499",
      "-Scene",
      "session",
      "-Realtime",
      "-At",
      "2.0",
      "-ScriptPath",
      "C:\\temp\\popover.json",
      "-SkipServiceStatus",
    ]);
  });

  test("gates on verify-rune-gui.ps1 exit code 0 and screenshot.ok === true", () => {
    const passed = parseVerifyRuneOutput(JSON.stringify({ ok: true, screenshot: { ok: true, bytes: 1200 } }), 0);
    expect(passed).toMatchObject({ ok: true, exitCode: 0, reason: "" });
    const screenshotFailed = parseVerifyRuneOutput(JSON.stringify({ ok: true, screenshot: { ok: false } }), 0);
    expect(screenshotFailed).toMatchObject({ ok: false, exitCode: 0 });
    expect(screenshotFailed.reason).toBe("verify-rune-gui.ps1 gate failed (exit 0): ok=true, screenshot.ok=false");
    const exitFailed = parseVerifyRuneOutput(JSON.stringify({ ok: false, screenshot: { ok: true }, failures: ["run.exitCode"] }), 1);
    expect(exitFailed).toMatchObject({ ok: false, exitCode: 1 });
    expect(exitFailed.reason).toBe("verify-rune-gui.ps1 gate failed (exit 1): run.exitCode");
    const notJson = parseVerifyRuneOutput("not-json", 0);
    expect(notJson).toMatchObject({ ok: false, exitCode: 0, data: null });
    expect(notJson.reason).toContain("verify-rune-gui.ps1 output is not valid JSON (exit 0):");
  });

  test("gates visual decisions by surface and confidence >= 0.7", () => {
    const defaultOnlyPass = {
      no_overlap_or_clipping: { type: "noul", noul: 0.92, confidence: 0.92 },
      clean_layout_render: { type: "noul", noul: 0.95, confidence: 0.95 },
      contrast_and_legibility: { type: "score", score: 1.85, confidence: 0.88 },
      popover_visible: { type: "noul", noul: 0.02, confidence: 0.98 },
      popover_updated_timestamp: { type: "noul", noul: 0.01, confidence: 0.99 },
      popover_pace_footer_separation: { type: "noul", noul: 0.01, confidence: 0.99 },
    };
    expect(evaluateVisualDecision(defaultOnlyPass, spec, "default").ok).toBe(true);

    const popoverEval = evaluateVisualDecision(defaultOnlyPass, spec, "popover");
    expect(popoverEval.ok).toBe(false);
    expect(popoverEval.failures).toEqual([
      "popover_visible: noul=0.02 (< 0.8, conf=0.98)",
      "popover_updated_timestamp: noul=0.01 (< 0.8, conf=0.99)",
      "popover_pace_footer_separation: noul=0.01 (< 0.8, conf=0.99)",
    ]);

    const lowConfOnOptional = {
      ...defaultOnlyPass,
      popover_visible: { type: "noul", noul: 0.02, confidence: 0.65 },
    };
    const lowConfEval = evaluateVisualDecision(lowConfOnOptional, spec, "default");
    expect(lowConfEval.ok).toBe(false);
    expect(lowConfEval.failures).toEqual([]);
    expect(lowConfEval.lowConfidence).toEqual(["popover_visible: confidence=0.65 (< 0.7)"]);

    const popoverPass = {
      ...defaultOnlyPass,
      popover_visible: { type: "noul", noul: 0.95, confidence: 0.95 },
      popover_updated_timestamp: { type: "noul", noul: 0.9, confidence: 0.9 },
      popover_pace_footer_separation: { type: "noul", noul: 0.85, confidence: 0.85 },
    };
    expect(evaluateVisualDecision(popoverPass, spec, "popover").ok).toBe(true);
  });
});

describe("B62 harness regression checks", () => {
  test("evaluateVisualDecision fails when a required question is missing from spec", () => {
    const partialSpec = {
      ...spec,
      questions: {
        clean_layout_render: spec.questions.clean_layout_render,
        contrast_and_legibility: spec.questions.contrast_and_legibility,
      },
    };
    const res = evaluateVisualDecision(
      {
        clean_layout_render: { type: "noul", noul: 0.95, confidence: 0.95 },
        contrast_and_legibility: { type: "score", score: 1.8, confidence: 0.9 },
      },
      partialSpec,
      "default",
    );
    expect(res.ok).toBe(false);
    expect(res.failures).toContain("no_overlap_or_clipping: required question missing from spec");
    expect(res.results).toContainEqual({
      key: "no_overlap_or_clipping",
      type: "unknown",
      required: true,
      value: null,
      confidence: 0,
      passed: false,
      uncertain: true,
    });
  });

  test("multi-line control row range matches changes on line 2+ of the row or meta", () => {
    const source = [
      "const TUI_CONTROL_META = {",
      '  "agy-multi": {',
      '    searchDesc: "Multi line search description",',
      "  },",
      "};",
      "const RUNE_SETTINGS_CONTROL_ROWS = [",
      "  rsw(",
      '    "antigravity",',
      '    "toggle",',
      '    "agy-multi",',
      '    "Multi title",',
      '    "Multi description",',
      "  ),",
      "] as const;",
    ].join("\n");
    const rows = extractSettingsControlRows(source);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "agy-multi", line: 7, endLine: 13, metaLine: 2, metaEndLine: 4 });
    const pairs = buildSettingsDriftPairs(rows, []);
    expect(pairs[0].tuiEndLine).toBe(13);

    const driftCheck = (tuiChanged: Set<number>) =>
      shouldCheckSettingsDrift({ tuiChanged, tomlChanged: undefined, controlRows: rows, driftPairs: pairs });
    expect(driftCheck(new Set([12]))).toBe(true);
    expect(driftCheck(new Set([3]))).toBe(true);
    expect(driftCheck(new Set([1]))).toBe(false);
  });

  test("child process helpers set windowsHide: true", () => {
    const copySource = readFileSync(path.join(repoRoot, "scripts/check-copy.mjs"), "utf8");
    const visualSource = readFileSync(path.join(repoRoot, "scripts/check-rune-visual.mjs"), "utf8");
    const defaultExecBody = copySource.match(/function defaultExec[\s\S]*?\n}/)?.[0] ?? "";
    expect(defaultExecBody).toContain("windowsHide: true");
    const spawnBody = visualSource.match(/function defaultSpawnPowerShell[\s\S]*?\n}/)?.[0] ?? "";
    expect(spawnBody.match(/windowsHide: true/g) ?? []).toHaveLength(2);
  });
});

describe("B41 and B44 regression checks", () => {
  const visualEnv = { USERPROFILE: "C:\\Users\\tester", TEMP: "C:\\Temp" };

  test.each([
    {
      name: "Title Case strings with SELECT/CREATE words",
      source: ['const a = "Select a quota mode";', 'const b = "Create a new session";'].join("\n"),
      expected: ["Select a quota mode", "Create a new session"],
    },
    {
      name: "Title Case strings with Git/Node words",
      source: ['const a = "Git worktree removed.";', 'const b = "Node runtime is missing.";'].join("\n"),
      expected: ["Git worktree removed.", "Node runtime is missing."],
    },
    {
      name: "Title Case UI prop with Git word",
      source: 'const row = { title: "Git worktrees" };',
      expected: ["Git worktrees"],
    },
    {
      name: "Title Case strings without lowercase words",
      source: ['const a = "Quota Bridge Ready";', 'const b = "MCP Server Status";'].join("\n"),
      expected: ["Quota Bridge Ready", "MCP Server Status"],
    },
    {
      name: "text property UI strings",
      source: 'const item = { text: "Quota Ready" };',
      expected: ["Quota Ready"],
    },
    {
      name: "nested ternary property UI strings",
      source: 'const item = { title: busy ? "Working Now" : retry ? "Retrying Now" : "Ready Now" };',
      expected: ["Working Now", "Retrying Now", "Ready Now"],
    },
    {
      name: "nested ternary JSX prop UI strings",
      source: 'const view = <Comp label={busy ? (retry ? "Retrying Soon" : "Ready Soon") : "Idle Now"} />;',
      expected: ["Retrying Soon", "Ready Soon", "Idle Now"],
    },
  ])("B41 extracts $name", ({ source, expected }) => {
    expect(extractCodeStrings(source, "src/tui.tsx").map((item) => item.text)).toEqual(expected);
  });

  const multilineSource = ["const msg = `First line", "second line", "third line`;"].join("\n");

  test.each([
    { changedLine: 1, kept: true },
    { changedLine: 2, kept: true },
    { changedLine: 3, kept: true },
    { changedLine: 4, kept: false },
  ])("B41 --changed matches multiline string span at line $changedLine", async ({ changedLine, kept }) => {
    const copyModule = await import("../scripts/check-copy.mjs");
    type CopyItem = { file: string; line: number; endLine?: number; text: string };
    const filter = (copyModule as unknown as {
      filterChangedCopyItems?: (items: CopyItem[], changedLines: Set<number>) => CopyItem[];
    }).filterChangedCopyItems;
    const items = extractCodeStrings(multilineSource, "src/tui.tsx") as CopyItem[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ line: 1, endLine: 3 });
    const filtered = filter?.(items, new Set([changedLine])) ?? [];
    expect(filtered).toHaveLength(kept ? 1 : 0);
  });

  test.each([
    { name: "long flag token", argv: ["-Scene", "--other"], flag: "-Scene" },
    { name: "short flag token", argv: ["--server-url", "-x"], flag: "--server-url" },
    { name: "inline flag token", argv: ["--theme=--other"], flag: "--theme=--other" },
    { name: "known boolean flag", argv: ["-Surface", "-Realtime"], flag: "-Surface" },
  ])("B44 rejects $name as flag value", ({ argv, flag }) => {
    expect(() => parseVisualArgs(argv, visualEnv, "D:\\repo")).toThrow(`Missing value for flag: ${flag}`);
  });

  test.each([
    { name: "TEMP", env: visualEnv, expectedDir: path.join("C:\\Temp", "opencode") },
    { name: "TMP fallback", env: { USERPROFILE: "C:\\Users\\tester", TMP: "D:\\Tmp" }, expectedDir: path.join("D:\\Tmp", "opencode") },
  ])("B44 default screenshot path is unique per run ($name)", ({ env, expectedDir }) => {
    const first = parseVisualArgs([], env, "D:\\repo").screenshotPath;
    const second = parseVisualArgs([], env, "D:\\repo").screenshotPath;
    expect(path.dirname(first)).toBe(expectedDir);
    expect(path.basename(first)).toMatch(/^agy-rune-visual-\d+-\d+-\d+\.png$/);
    expect(path.basename(second)).toMatch(/^agy-rune-visual-\d+-\d+-\d+\.png$/);
    expect(second).not.toBe(first);
  });
});
