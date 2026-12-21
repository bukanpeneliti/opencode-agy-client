import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  clearAgyQuotaCache,
} from "../src/binary.js";
import {
  QUOTA_BRIDGE_TOKEN_ENV,
  startAgyQuotaBridge,
  type AgyQuotaBridgeHandle,
} from "../src/quota-bridge.js";

const VALID_TOKEN = "p".repeat(40);
const TIMEOUT_MS = process.env.CI ? 1_500 : 600;

const FAKE_AGY_LINES = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const dir = process.cwd();',
  'const apiKey = process.env.GEMINI_API_KEY || "";',
  'const mode = apiKey.split(";")[0].replace(/^fakemode=/, "");',
  'const req = (apiKey.split(";").map((p) => p.trim()).find((p) => p.startsWith("req=")) || "req=0").slice(4);',
  'const args = process.argv.slice(2);',
  'const jsonFlag = args.includes("--json");',
  'fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ mode, req, args }) + "\\n");',
  'function writePid(name) { fs.writeFileSync(path.join(dir, name + "-" + req + ".pid"), String(process.pid)); }',
  'function writeMarker(name) { fs.writeFileSync(path.join(dir, name + "-" + req), "1"); }',
  'const JSON_OUTPUT = JSON.stringify({ command: { data: { groups: [{ name: "Gemini", buckets: [{ name: "5 Hour Remaining", remaining_fraction: 0.75, reset_time: "2026-12-12T05:00:00Z" }] }] } } });',
  'const TSV_OUTPUT = "Gemini\\t5 Hour Remaining\\t42\\t2026-12-12T05:00:00Z\\nClaude / GPT\\tWeekly\\t80\\t2026-12-19T05:00:00Z\\n";',
  'if (mode === "successJson") {',
  '  if (!jsonFlag) { process.stderr.write("expected --json\\n"); process.exit(2); }',
  '  process.stdout.write(JSON_OUTPUT);',
  '  process.exit(0);',
  '}',
  'if (mode === "fallbackTsv") {',
  '  if (jsonFlag) { process.stderr.write("unknown flag: --json\\n"); process.exit(1); }',
  '  process.stdout.write(TSV_OUTPUT);',
  '  process.exit(0);',
  '}',
  'if (mode === "emptyBuckets") {',
  '  process.stdout.write(JSON.stringify({ command: { data: { groups: [] } } }));',
  '  process.exit(0);',
  '}',
  'if (mode === "timeout") {',
  '  writePid("timeout");',
  '  setInterval(() => {}, 1000);',
  '}',
  'if (mode === "oversized") {',
  '  writePid("oversized");',
  '  const chunk = Buffer.alloc(1024 * 1024 + 128 * 1024, 120);',
  '  process.stdout.write(chunk);',
  '  setInterval(() => {}, 1000);',
  '}',
  'if (mode === "slowSuccess") {',
  '  writePid("slowSuccess");',
  '  writeMarker("slowSuccess.started");',
  '  setTimeout(() => {',
  '    process.stdout.write(JSON_OUTPUT, () => {',
  '      writeMarker("slowSuccess.done");',
  '      process.exit(0);',
  '    });',
  '  }, 150);',
  '}',
];

type Action =
  | { readonly op: "reqSuccessJson" }
  | { readonly op: "reqFallbackTsv" }
  | { readonly op: "reqTimeoutAndKill" }
  | { readonly op: "reqOversizedStdout" }
  | { readonly op: "reqEmptyBuckets" }
  | { readonly op: "close" };

type CallbackBucket = "fetchedJson" | "fetchedFallback" | "fetchedOther" | "errorTimeout" | "errorOversized" | "errorOther";

const CALLBACK_BUCKETS: readonly CallbackBucket[] = [
  "fetchedJson",
  "fetchedFallback",
  "fetchedOther",
  "errorTimeout",
  "errorOversized",
  "errorOther",
];

function newCallbackCounts(): Record<CallbackBucket, number> {
  return { fetchedJson: 0, fetchedFallback: 0, fetchedOther: 0, errorTimeout: 0, errorOversized: 0, errorOther: 0 };
}

function bucketForMode(mode: string): CallbackBucket | null {
  if (mode === "successJson" || mode === "slowSuccess") return "fetchedJson";
  if (mode === "fallbackTsv") return "fetchedFallback";
  if (mode === "timeout") return "errorTimeout";
  if (mode === "oversized") return "errorOversized";
  return null;
}

interface App {
  tempDir: string;
  prevAgyBin: string | undefined;
  prevTokenEnv: string | undefined;
  handle: AgyQuotaBridgeHandle;
  token: string;
  requestSeq: number;
  modeQueue: Array<{ readonly mode: string; readonly req: number; readonly resolveClaim: () => void }>;
  readonly claimByReq: Map<number, Promise<void>>;
  fetchTurnChain: Promise<void>;
  readonly inFlight: Set<Promise<unknown>>;
  closeStarted: boolean;
  callbacks: Record<CallbackBucket, number>;
  expectedCallbacks: Record<CallbackBucket, number>;
  completedCallbacks: Record<CallbackBucket, number>;
  lateCallbacks: number;
  closed: boolean;
  closeDone: boolean;
  probePromise: Promise<void> | undefined;
  probePending: boolean;
}

interface Snap {
  readonly closed: boolean;
  readonly closeDone: boolean;
  readonly active: boolean;
  readonly callbacks: Record<CallbackBucket, number>;
  readonly expectedCallbacks: Record<CallbackBucket, number>;
  readonly completedCallbacks: Record<CallbackBucket, number>;
  readonly lateCallbacks: number;
  readonly probePending: boolean;
}

interface HttpOutcome {
  readonly status: number | "err";
  readonly body: any;
  readonly text: string;
  readonly elapsedMs: number;
  readonly error?: string;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function waitForPidDead(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  }
  return !isPidAlive(pid);
}

async function waitForFile(file: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  return fs.existsSync(file);
}

function readPid(dir: string, name: string): number | undefined {
  try {
    const raw = fs.readFileSync(path.join(dir, name + ".pid"), "utf8").trim();
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function readCalls(dir: string): Array<{ readonly mode: string; readonly req?: string; readonly args: readonly string[] }> {
  try {
    const raw = fs.readFileSync(path.join(dir, "calls.log"), "utf8");
    return raw
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function enqueueMode(app: App, mode: string, countExpected = true): number {
  const req = ++app.requestSeq;
  let resolveClaim!: () => void;
  const claim = new Promise<void>((resolve) => {
    resolveClaim = resolve;
  });
  app.modeQueue.push({ mode, req, resolveClaim });
  app.claimByReq.set(req, claim);
  if (countExpected) {
    const bucket = bucketForMode(mode);
    if (bucket) app.expectedCallbacks[bucket] += 1;
  }
  return req;
}

function callsForReq(app: App, req: number): Array<{ readonly mode: string; readonly req?: string; readonly args: readonly string[] }> {
  return readCalls(app.tempDir).filter((call) => String(call.req) === String(req));
}

async function requestBridge(app: App): Promise<HttpOutcome> {
  const started = Date.now();
  try {
    const res = await fetch(app.handle.url, {
      headers: { Authorization: "Bearer " + app.token },
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body, text, elapsedMs: Date.now() - started };
  } catch (err) {
    return {
      status: "err",
      body: undefined,
      text: "",
      elapsedMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function startModeRequest(app: App, mode: string): Promise<{ readonly req: number; readonly outcomePromise: Promise<HttpOutcome> }> {
  const req = enqueueMode(app, mode);
  const previousTurn = app.fetchTurnChain;
  let releaseTurn!: () => void;
  app.fetchTurnChain = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  await previousTurn;
  const outcomePromise = requestBridge(app);
  const claim = app.claimByReq.get(req);
  await Promise.race([
    claim ?? Promise.resolve(),
    outcomePromise.then(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  ]);
  releaseTurn();
  app.claimByReq.delete(req);
  return { req, outcomePromise };
}

async function closeBridge(app: App): Promise<void> {
  if (app.closeDone) {
    const elapsedStarted = Date.now();
    await app.handle.close();
    assert(Date.now() - elapsedStarted < 2_000, "close-idempotent-and-fast", "repeated close() did not resolve quickly");
    return;
  }

  app.closeStarted = true;
  while (app.inFlight.size > 0) {
    await Promise.allSettled([...app.inFlight]);
  }
  const req = enqueueMode(app, "slowSuccess", false);
  let probeSettled = false;
  const probe = fetch(app.handle.url, {
    headers: { Authorization: "Bearer " + app.token },
  })
    .then(async (res) => {
      await res.text().catch(() => {});
    })
    .catch(() => {})
    .finally(() => {
      probeSettled = true;
    });
  app.probePromise = probe;
  app.probePending = true;

  const startedFile = path.join(app.tempDir, `slowSuccess.started-${req}`);
  const started = await waitForFile(startedFile, 2_000);
  assert(started, "close-probe-starts-child", "close probe did not start the fake agy child before close()");

  app.closed = true;
  const closeStarted = Date.now();
  const first = app.handle.close();
  const second = app.handle.close();
  await Promise.all([first, second]);
  const closeElapsed = Date.now() - closeStarted;
  assert(closeElapsed < 3_000, "close-terminates-quickly", "close() took " + closeElapsed + "ms");

  const doneFile = path.join(app.tempDir, `slowSuccess.done-${req}`);
  const finished = await waitForFile(doneFile, 3_000);
  assert(finished, "close-probe-finishes-child", "close probe child did not finish");
  await new Promise<void>((resolve) => setTimeout(resolve, 250));
  await probe;
  assert(probeSettled, "close-probe-http-settled", "close probe fetch did not settle");

  const probePid = readPid(app.tempDir, `slowSuccess-${req}`);
  assert(probePid !== undefined, "close-probe-pid-recorded", "close probe child did not record its pid");
  if (probePid !== undefined) {
    const dead = await waitForPidDead(probePid, 2_000);
    assert(dead, "close-probe-child-exits", "close probe child process " + probePid + " stayed alive");
  }
  app.claimByReq.delete(req);
  app.probePending = false;
  app.closeDone = true;
}

const bridgeHost = host<App, Action, void, Snap>({
  async open() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-bridge-proc-"));
    const prevAgyBin = process.env.AGY_BIN;
    const prevTokenEnv = process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const scriptPath = process.platform === "win32" ? path.join(tempDir, "usage") : path.join(tempDir, "agy");
    const scriptSource = (process.platform === "win32" ? "" : "#!/usr/bin/env bun\n") + FAKE_AGY_LINES.join("\n") + "\n";
    fs.writeFileSync(scriptPath, scriptSource, "utf8");
    let agyBin: string;
    if (process.platform === "win32") {
      agyBin = path.join(tempDir, "agy.exe");
      try {
        fs.linkSync(process.execPath, agyBin);
      } catch {
        fs.copyFileSync(process.execPath, agyBin);
      }
    } else {
      fs.chmodSync(scriptPath, 0o755);
      agyBin = scriptPath;
    }
    process.env.AGY_BIN = agyBin;
    clearAgyQuotaCache();
    const app: App = {
      tempDir,
      prevAgyBin,
      prevTokenEnv,
      handle: undefined as unknown as AgyQuotaBridgeHandle,
      token: VALID_TOKEN,
      requestSeq: 0,
      modeQueue: [],
      claimByReq: new Map(),
      fetchTurnChain: Promise.resolve(),
      inFlight: new Set(),
      closeStarted: false,
      callbacks: newCallbackCounts(),
      expectedCallbacks: newCallbackCounts(),
      completedCallbacks: newCallbackCounts(),
      lateCallbacks: 0,
      closed: false,
      closeDone: false,
      probePromise: undefined,
      probePending: false,
    };
    try {
      const handle = await startAgyQuotaBridge({
        getAgyVersion: () => "1.6.0",
        resolveAuth: async () => {
          const next = app.modeQueue.shift();
          next?.resolveClaim();
          return {
            authMethod: "gemini-api-key",
            apiKey: "fakemode=" + (next?.mode ?? "successJson") + ";req=" + (next?.req ?? ++app.requestSeq),
          };
        },
        token: VALID_TOKEN,
        port: 0,
        cwd: tempDir,
        timeoutMs: TIMEOUT_MS,
        cacheTtlMs: 0,
        onQuotaFetched: (payload) => {
          const entries = payload.entries as readonly { readonly percentRemaining?: number }[];
          const bucket: CallbackBucket =
            entries.length === 2 ? "fetchedFallback" : entries.length === 1 && entries[0]?.percentRemaining === 75 ? "fetchedJson" : "fetchedOther";
          app.callbacks[bucket] += 1;
          if (app.closed) app.lateCallbacks += 1;
        },
        onQuotaError: (err) => {
          const message = err instanceof Error ? err.message : String(err);
          const bucket: CallbackBucket = message.includes("timed out")
            ? "errorTimeout"
            : message.includes("stdout exceeded")
              ? "errorOversized"
              : "errorOther";
          app.callbacks[bucket] += 1;
          if (app.closed) app.lateCallbacks += 1;
        },
      });
      app.handle = handle;
      return app;
    } catch (err) {
      if (prevAgyBin === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = prevAgyBin;
      if (prevTokenEnv === undefined) delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
      else process.env[QUOTA_BRIDGE_TOKEN_ENV] = prevTokenEnv;
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
      throw err;
    }
  },
  async act(app, action) {
    let release: (() => void) | undefined;
    let gate: Promise<void> | undefined;
    if (action.op !== "close" && !app.closeStarted) {
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      app.inFlight.add(gate);
    }
    try {
      if (action.op === "close") {
        await closeBridge(app);
        return;
      }
      if (app.closeDone || app.closeStarted) return;
      if (action.op === "reqSuccessJson") {
        const fetchedBefore = app.callbacks.fetchedJson;
        const { req, outcomePromise } = await startModeRequest(app, "successJson");
        const outcome = await outcomePromise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert(outcome.status === 200, "success-json-returns-200", "expected 200, got " + outcome.status + " " + outcome.text);
        const entry = outcome.body?.entries?.[0];
        assert(
          outcome.body?.version === "quota-v1" &&
            Array.isArray(outcome.body.entries) &&
            outcome.body.entries.length === 1 &&
            entry.kind === "percent" &&
            entry.resultType === "quota" &&
            entry.name === "Gemini 5h" &&
            entry.label === "Gemini 5h" &&
            entry.percentRemaining === 75 &&
            entry.resetTimeIso === "2026-12-12T05:00:00.000Z",
          "success-json-returns-quota-v1-payload",
          "unexpected payload: " + outcome.text,
        );
        assert(
          app.callbacks.fetchedJson - fetchedBefore >= 1,
          "success-json-triggers-on-quota-fetched",
          "onQuotaFetched delta=" + (app.callbacks.fetchedJson - fetchedBefore),
        );
        app.completedCallbacks.fetchedJson += 1;
        const calls = callsForReq(app, req);
        assert(
          calls.length === 1 && calls[0].mode === "successJson" && calls[0].args.includes("--json"),
          "success-json-spawns-agy-once",
          "calls=" + JSON.stringify(calls),
        );
        return;
      }
      if (action.op === "reqFallbackTsv") {
        const fetchedBefore = app.callbacks.fetchedFallback;
        const { req, outcomePromise } = await startModeRequest(app, "fallbackTsv");
        const outcome = await outcomePromise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert(outcome.status === 200, "fallback-tsv-returns-200", "expected 200, got " + outcome.status + " " + outcome.text);
        const entries = outcome.body?.entries;
        assert(
          outcome.body?.version === "quota-v1" &&
            Array.isArray(entries) &&
            entries.length === 2 &&
            entries[0].name === "Gemini 5h" &&
            entries[0].percentRemaining === 42 &&
            entries[0].resetTimeIso === "2026-12-12T05:00:00.000Z" &&
            entries[1].name === "Claude/GPT Weekly" &&
            entries[1].percentRemaining === 80 &&
            entries[1].resetTimeIso === "2026-12-19T05:00:00.000Z",
          "fallback-tsv-returns-quota-v1-payload",
          "unexpected payload: " + outcome.text,
        );
        assert(
          app.callbacks.fetchedFallback - fetchedBefore >= 1,
          "fallback-tsv-triggers-on-quota-fetched",
          "onQuotaFetched delta=" + (app.callbacks.fetchedFallback - fetchedBefore),
        );
        app.completedCallbacks.fetchedFallback += 1;
        const calls = callsForReq(app, req);
        assert(
          calls.length === 2 &&
            calls[0].mode === "fallbackTsv" &&
            calls[0].args.includes("--json") &&
            calls[1].mode === "fallbackTsv" &&
            !calls[1].args.includes("--json"),
          "fallback-tsv-retries-plain-usage",
          "calls=" + JSON.stringify(calls),
        );
        return;
      }
      if (action.op === "reqTimeoutAndKill") {
        const errorsBefore = app.callbacks.errorTimeout;
        const { req, outcomePromise } = await startModeRequest(app, "timeout");
        const outcome = await outcomePromise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert(outcome.status === 502, "timeout-returns-502", "expected 502, got " + outcome.status + " " + outcome.text);
        assert(
          outcome.elapsedMs < 2_500,
          "timeout-response-bounded",
          "timeout response took " + outcome.elapsedMs + "ms",
        );
        assert(
          app.callbacks.errorTimeout - errorsBefore >= 1,
          "timeout-triggers-on-quota-error",
          "onQuotaError delta=" + (app.callbacks.errorTimeout - errorsBefore),
        );
        app.completedCallbacks.errorTimeout += 1;
        const pid = readPid(app.tempDir, `timeout-${req}`);
        assert(pid !== undefined, "timeout-child-pid-recorded", "slow child did not record its pid");
        if (pid !== undefined) {
          const dead = await waitForPidDead(pid, 2_000);
          assert(dead, "timeout-kills-slow-child", "slow child process " + pid + " stayed alive after timeout");
        }
        assert(
          typeof outcome.body?.error === "string" && outcome.body.error.includes("timed out"),
          "timeout-error-message",
          "unexpected timeout error: " + outcome.text,
        );
        return;
      }
      if (action.op === "reqOversizedStdout") {
        const errorsBefore = app.callbacks.errorOversized;
        const { req, outcomePromise } = await startModeRequest(app, "oversized");
        const outcome = await outcomePromise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert(
          outcome.status === 502,
          "oversized-stdout-returns-502",
          "expected 502, got " + outcome.status + " " + outcome.text,
        );
        assert(
          outcome.elapsedMs < 2_500,
          "oversized-stdout-response-bounded",
          "oversized response took " + outcome.elapsedMs + "ms",
        );
        assert(
          app.callbacks.errorOversized - errorsBefore >= 1,
          "oversized-stdout-triggers-on-quota-error",
          "onQuotaError delta=" + (app.callbacks.errorOversized - errorsBefore),
        );
        app.completedCallbacks.errorOversized += 1;
        const pid = readPid(app.tempDir, `oversized-${req}`);
        assert(pid !== undefined, "oversized-stdout-child-pid-recorded", "oversized child did not record its pid");
        if (pid !== undefined) {
          const dead = await waitForPidDead(pid, 2_000);
          assert(dead, "oversized-stdout-kills-child", "oversized child process " + pid + " stayed alive");
        }
        assert(
          typeof outcome.body?.error === "string" &&
            outcome.body.error.includes("stdout exceeded 1048576 bytes"),
          "oversized-stdout-error-message",
          "unexpected oversized error: " + outcome.text,
        );
        return;
      }
      if (action.op === "reqEmptyBuckets") {
        const { req, outcomePromise } = await startModeRequest(app, "emptyBuckets");
        const outcome = await outcomePromise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert(
          outcome.status === 503,
          "empty-buckets-returns-503",
          "expected 503, got " + outcome.status + " " + outcome.text,
        );
        assert(
          typeof outcome.body?.error === "string" &&
            outcome.body.error.includes("No quota buckets returned by agy usage"),
          "empty-buckets-error-message",
          "unexpected empty buckets error: " + outcome.text,
        );
        const calls = callsForReq(app, req);
        assert(
          calls.length === 1 && calls[0].mode === "emptyBuckets",
          "empty-buckets-spawns-agy-once",
          "calls=" + JSON.stringify(calls),
        );
        return;
      }
    } finally {
      release?.();
      if (gate) app.inFlight.delete(gate);
    }
  },
  observe(app): Snap {
    return {
      closed: app.closed,
      closeDone: app.closeDone,
      active: app.handle?.active ?? false,
      callbacks: { ...app.callbacks },
      expectedCallbacks: { ...app.expectedCallbacks },
      completedCallbacks: { ...app.completedCallbacks },
      lateCallbacks: app.lateCallbacks,
      probePending: app.probePending,
    };
  },
  async close(app) {
    try {
      while (app.inFlight.size > 0) {
        await Promise.allSettled([...app.inFlight]);
      }
      if (app.probePromise) {
        await Promise.race([
          app.probePromise.catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
        ]);
      }
      if (app.handle) await app.handle.close().catch(() => {});
      app.closed = true;
      app.closeDone = true;
      for (const bucket of CALLBACK_BUCKETS) {
        assert(
          app.callbacks[bucket] === app.expectedCallbacks[bucket],
          `callback-count-exact-${bucket}`,
          `${bucket}: callbacks=${app.callbacks[bucket]} expected=${app.expectedCallbacks[bucket]}`,
        );
      }
    } finally {
      let pidFiles: string[] = [];
      try {
        pidFiles = fs.readdirSync(app.tempDir).filter((name) => name.endsWith(".pid"));
      } catch {}
      for (const file of pidFiles) {
        const pid = readPid(app.tempDir, file.slice(0, -4));
        if (pid !== undefined && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      clearAgyQuotaCache();
      if (app.prevAgyBin === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = app.prevAgyBin;
      if (app.prevTokenEnv === undefined) delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
      else process.env[QUOTA_BRIDGE_TOKEN_ENV] = app.prevTokenEnv;
      try {
        fs.rmSync(app.tempDir, { recursive: true, force: true });
      } catch {}
    }
  },
});

export default test<Action, Record<string, never>, { bridge: typeof bridgeHost }>({
  id: "quota-bridge-process",
  maxSteps: 8,
  concurrency: 2,
  cover: {
    "json-ok": 5,
    "tsv-fallback": 5,
    "timeout-kill": 5,
    "oversized-kill": 5,
    closed: 5,
  },
  hosts: { bridge: bridgeHost },
  state: () => ({}),
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.bridge;
    if (snap.closeDone) return [];
    return [
      choice({ op: "reqSuccessJson" }, 3),
      choice({ op: "reqFallbackTsv" }, 3),
      choice({ op: "reqTimeoutAndKill" }, 2),
      choice({ op: "reqOversizedStdout" }, 2),
      choice({ op: "reqEmptyBuckets" }, 2),
      choice({ op: "close" }, 2),
    ];
  },
  act(w, action) {
    w.hosts.bridge.send(action);
  },
  check(w) {
    const snap = w.snapshots.bridge;
    if (snap.callbacks.fetchedJson > 0) w.collect("json-ok");
    if (snap.callbacks.fetchedFallback > 0) w.collect("tsv-fallback");
    if (snap.callbacks.errorTimeout > 0) w.collect("timeout-kill");
    if (snap.callbacks.errorOversized > 0) w.collect("oversized-kill");
    if (snap.closeDone) w.collect("closed");
    assert(
      snap.lateCallbacks === 0,
      "no-late-callbacks-after-close",
      "observed " + snap.lateCallbacks + " callback(s) after close()",
    );
    assert(!snap.closeDone || !snap.active, "closed-handle-is-inactive", "handle remained active after close()");
    assert(!snap.probePending || snap.closed, "probe-runs-only-while-closing", "close probe pending on an open bridge");
    for (const bucket of CALLBACK_BUCKETS) {
      assert(
        snap.callbacks[bucket] <= snap.expectedCallbacks[bucket],
        `callbacks-${bucket}-within-expected`,
        `${bucket}: callbacks=${snap.callbacks[bucket]} expected=${snap.expectedCallbacks[bucket]}`,
      );
      assert(
        snap.callbacks[bucket] >= snap.completedCallbacks[bucket],
        `callbacks-${bucket}-cover-completed`,
        `${bucket}: callbacks=${snap.callbacks[bucket]} completed=${snap.completedCallbacks[bucket]}`,
      );
    }
  },
});
