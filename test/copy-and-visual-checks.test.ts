import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  evaluateCopyItem,
  evaluateDriftPair,
  extractCodeStrings,
  extractPluginTomlStrings,
  isVersionAtLeast,
  packCopyBatches,
  packDriftBatches,
  parseChangedLinesByFile,
  parseSemver,
  preflightGeminiApi,
} from "../scripts/check-copy.mjs";
import {
  buildVerifyRuneArgs,
  evaluateVisualDecision,
  parseVerifyRuneOutput,
  parseVisualArgs,
} from "../scripts/check-rune-visual.mjs";

const repoRoot = path.resolve(import.meta.dir, "..");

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
      {
        file: "src/rune/plugin.toml",
        line: 8,
        text: "Show the Antigravity quota pill above the input box",
        kind: "toml.settings_search.description",
      },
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

    const driftBatches = packDriftBatches([
      {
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
      },
    ]);
    expect(driftBatches).toHaveLength(1);
    expect(Object.keys(driftBatches[0].body.questions)).toHaveLength(16);
    expect(driftBatches[0].stdinText.trim().split("\n")).toHaveLength(16);
  });
});

describe("check-copy threshold and confidence gating", () => {
  const item = { file: "src/tui.tsx", line: 12, text: "Sample message." };

  test("passes cleanly when jargon < 0.5, clarity >= 1.5, and confidence >= 0.7", () => {
    const res = evaluateCopyItem(
      item,
      { type: "noul", noul: 0.49, confidence: 0.7 },
      { type: "score", score: 1.5, confidence: 0.7 },
    );
    expect(res.failed).toBe(false);
    expect(res.uncertain).toBe(false);
    expect(res.shouldPrint).toBe(false);
  });

  test("fails high-confidence jargon >= 0.5 or clarity < 1.5", () => {
    const jargonFail = evaluateCopyItem(
      item,
      { type: "noul", noul: 0.5, confidence: 0.7 },
      { type: "score", score: 1.8, confidence: 0.9 },
    );
    expect(jargonFail.jargonFlag).toBe(true);
    expect(jargonFail.failed).toBe(true);
    expect(jargonFail.shouldPrint).toBe(true);

    const clarityFail = evaluateCopyItem(
      item,
      { type: "noul", noul: 0.1, confidence: 0.95 },
      { type: "score", score: 1.49, confidence: 0.7 },
    );
    expect(clarityFail.clarityFlag).toBe(true);
    expect(clarityFail.failed).toBe(true);
    expect(clarityFail.shouldPrint).toBe(true);
  });

  test("prints low-confidence items without counting them as high-confidence failures", () => {
    const uncertain = evaluateCopyItem(
      item,
      { type: "noul", noul: 0.6, confidence: 0.69 },
      { type: "score", score: 1.2, confidence: 0.69 },
    );
    expect(uncertain.uncertain).toBe(true);
    expect(uncertain.shouldPrint).toBe(true);
    expect(uncertain.failed).toBe(false);
  });

  test("gates drift pairs with >= 0.5 and confidence >= 0.7", () => {
    const pair = {
      id: "agy-x",
      tuiFile: "src/tui-helpers.ts",
      tuiLine: 1,
      tuiTitle: "A",
      tuiDescription: "B",
      tomlFile: "src/rune/plugin.toml",
      tomlLine: 2,
      tomlTitle: "C",
      tomlDescription: "D",
      missingInToml: false,
    };
    expect(evaluateDriftPair(pair, { type: "noul", noul: 0.5, confidence: 0.7 }).failed).toBe(true);
    const lowConf = evaluateDriftPair(pair, { type: "noul", noul: 0.75, confidence: 0.65 });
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
    const ok = preflightGeminiApi((_cmd, args) => {
      if (args[0] === "--version") return "gemini-api 0.8.0\n";
      if (args[0] === "decide") return "Usage: gemini-api decide\n";
      if (args[0] === "whoami") {
        return JSON.stringify({
          credentials: { "api-key": { source: "keyring", value: "AI******iw" }, "access-token": { source: "unset", value: "(not set)" } },
        });
      }
      throw new Error("unexpected");
    });
    expect(ok).toEqual({ version: "0.8.0", authSource: "api-key:keyring" });

    expect(() =>
      preflightGeminiApi((_cmd, args) => {
        if (args[0] === "--version") return "gemini-api 0.7.5\n";
        return "";
      }),
    ).toThrow(/0\.8\.0/);

    expect(() =>
      preflightGeminiApi((_cmd, args) => {
        if (args[0] === "--version") return "gemini-api 0.8.0\n";
        if (args[0] === "decide") return "Usage";
        return JSON.stringify({ credentials: { "api-key": { source: "unset" }, "access-token": { source: "unset" } } });
      }),
    ).toThrow(/no active credentials/i);
  });
});

describe("check-rune-visual spec, argument forwarding, and gates", () => {
  const spec = JSON.parse(readFileSync(path.join(repoRoot, "scripts/rune-visual-checks.json"), "utf8"));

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
      [
        "-ServerUrl",
        "http://127.0.0.1:18499",
        "-Scene",
        "session",
        "-Realtime",
        "-At",
        "2.0",
        "-Script",
        "C:\\temp\\popover.json",
        "-Surface",
        "popover",
        "-SkipServiceStatus",
      ],
      { USERPROFILE: "C:\\Users\\tester", TEMP: "C:\\Temp" },
      "D:\\repo",
    );
    const args = buildVerifyRuneArgs(opts);
    expect(args).toEqual([
      "-NoProfile",
      "-File",
      path.join("C:\\Users\\tester", ".config", "opencode", "skills", "opencode-desktop", "scripts", "verify-rune-gui.ps1"),
      "-PluginDir",
      path.join("D:\\repo", "src", "rune"),
      "-IncludePluginIndex",
      "-ExpectPlugin",
      "opencode-agy-client",
      "-ScreenshotPath",
      path.join("C:\\Temp", "opencode", "agy-rune-visual.png"),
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
