import { execFile, spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  AgyNotFoundError,
  buildAgySpawnEnv,
  resolveAgyBinary,
  scrubSecrets,
  terminateProcessTree,
} from "./binary.js";

export { scrubSecrets };

export type HeadlessEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type HeadlessMode = "plan" | "accept-edits" | "auto";

const VALID_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);
const VALID_MODES: ReadonlySet<string> = new Set(["plan", "accept-edits", "auto"]);

export const AGY_TOOL_SCHEMA = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description: "Scoped task or question to delegate to unmodified `agy` in print mode.",
    },
    model: {
      type: "string",
      description:
        "Optional exact `agy` model label or ID (for example `Gemini 4 Hydrogen (Medium)` or `Claude Sonnet 5.5 (High)`).",
    },
    dir: {
      type: "string",
      description:
        "Optional workspace subdirectory to pass via `--add-dir` and use as working directory. Must resolve inside the workspace root.",
    },
    timeout: {
      type: ["string", "number"],
      description:
        "Timeout passed to `--print-timeout`, as a duration like `10m` or `300s` or integer milliseconds. Defaults to `10m`, clamped to `2h`.",
    },
    sandbox: {
      type: "boolean",
      description: "Run `agy` with `--sandbox` terminal restrictions enabled. Defaults to true.",
    },
    effort: {
      type: "string",
      enum: ["low", "medium", "high", "xhigh", "max"],
      description: "Optional reasoning effort (`--effort`: `low`, `medium`, `high`, `xhigh`, `max`).",
    },
    mode: {
      type: "string",
      enum: ["plan", "accept-edits", "auto"],
      description: "Optional Antigravity execution mode (`--mode`: `plan`, `accept-edits`, `auto`).",
    },
    jsonSchema: {
      type: ["string", "object"],
      description: "Optional JSON Schema string or object passed to `--json-schema` for structured output.",
    },
    disableSlashCommands: {
      type: "boolean",
      description: "Pass `--disable-slash-commands` so delegated prompts cannot invoke CLI slash commands. Defaults to true.",
    },
    continue: {
      type: "boolean",
      description: "Resume the most recent `agy` conversation (`--continue`).",
    },
    conversation: {
      type: "string",
      description: "Resume a specific `agy` conversation ID (`--conversation <id>`).",
    },
  },
  required: ["prompt"],
  additionalProperties: false,
} as const;

export interface HeadlessProgressUpdate {
  readonly status?: string;
  readonly stepType?: string;
  readonly stepIndex?: number;
}

export interface HeadlessAgyOptions {
  readonly prompt: string;
  readonly model?: string;
  readonly dir?: string;
  readonly timeout?: string | number;
  readonly sandbox?: boolean;
  readonly defaultSandbox?: boolean;
  readonly effort?: HeadlessEffort;
  readonly mode?: HeadlessMode;
  readonly jsonSchema?: string | Record<string, unknown>;
  readonly disableSlashCommands?: boolean;
  readonly continue?: boolean;
  readonly conversation?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (update: HeadlessProgressUpdate) => void | Promise<void>;
  readonly cooldownCheck?: (model?: string) => Promise<{ until: number; reason: string } | undefined>;
  readonly onUpstreamError?: (message: string, model?: string) => void;
  readonly maxConcurrency?: number;
  /** Injectable binary/command override for testing; production leaves undefined. */
  readonly command?: string;
  readonly prefixArgs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export interface HeadlessAgyResult {
  readonly content: string;
  readonly metadata: {
    readonly exitCode: number;
    readonly durationMs: number;
    readonly sandbox: boolean;
    readonly model?: string;
    readonly conversationId?: string;
    readonly usage?: Record<string, unknown>;
    readonly structuredOutput?: unknown;
    readonly deniedActions?: ReadonlyArray<Record<string, unknown>>;
    readonly warnings?: readonly string[];
    readonly error?: boolean;
    readonly code?: string;
    readonly truncatedStdout?: boolean;
    readonly truncatedStderr?: boolean;
  };
}

export class HeadlessAgyError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly exitCode = 1,
  ) {
    super(message);
    this.name = "HeadlessAgyError";
  }
}

const MAX_TIMEOUT_MS = 2 * 3_600_000;
const MAX_STDOUT_BYTES = 100_000;
const MAX_STDOUT_LINE_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 16_000;
const DEFAULT_MAX_CONCURRENCY = 2;
const CONVERSATION_ID_RE = /^[A-Za-z0-9._-]+$/;

interface SemaphoreWaiter {
  readonly limit: number;
  readonly wake: () => void;
}

let activeHeadlessCount = 0;
const headlessWaitQueue: SemaphoreWaiter[] = [];

function pumpSemaphore(): void {
  while (headlessWaitQueue.length > 0 && activeHeadlessCount < headlessWaitQueue[0].limit) {
    const next = headlessWaitQueue.shift()!;
    activeHeadlessCount++;
    next.wake();
  }
}

async function acquireHeadlessSlot(limit: number, signal?: AbortSignal): Promise<() => void> {
  const effectiveLimit = Math.max(1, Math.floor(limit));
  if (signal?.aborted) {
    throw new HeadlessAgyError("Delegated agy run was cancelled before start.", "CANCELLED");
  }
  if (activeHeadlessCount < effectiveLimit && headlessWaitQueue.length === 0) {
    activeHeadlessCount++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeHeadlessCount = Math.max(0, activeHeadlessCount - 1);
      pumpSemaphore();
    };
  }
  return new Promise<() => void>((resolve, reject) => {
    let settled = false;
    const waiter: SemaphoreWaiter = {
      limit: effectiveLimit,
      wake: () => {
        if (settled) return;
        settled = true;
        if (signal) {
          try {
            signal.removeEventListener("abort", onAbort);
          } catch {}
        }
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          activeHeadlessCount = Math.max(0, activeHeadlessCount - 1);
          pumpSemaphore();
        });
      },
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const idx = headlessWaitQueue.indexOf(waiter);
      if (idx >= 0) headlessWaitQueue.splice(idx, 1);
      pumpSemaphore();
      reject(new HeadlessAgyError("Delegated agy run was cancelled while queued.", "CANCELLED"));
    };
    headlessWaitQueue.push(waiter);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function normalizeTimeout(raw: string | number | undefined): { flagValue: string; ms: number } {
  if (raw === undefined) {
    return { flagValue: "10m", ms: 10 * 60_000 };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0 || !Number.isInteger(raw)) {
      throw new HeadlessAgyError(`Invalid timeout: ${raw}`, "INVALID_TIMEOUT");
    }
    const clamped = Math.min(raw, MAX_TIMEOUT_MS);
    const flagValue = `${Math.ceil(clamped / 1_000)}s`;
    return { flagValue, ms: clamped };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      return normalizeTimeout(Number(trimmed));
    }
    const match = /^([1-9]\d*)\s*(h|m|s|ms)$/i.exec(trimmed);
    if (match) {
      const n = Number(match[1]);
      const unit = match[2].toLowerCase();
      const rawMs =
        unit === "h"
          ? n * 3_600_000
          : unit === "m"
            ? n * 60_000
            : unit === "s"
              ? n * 1_000
              : n;
      if (rawMs > MAX_TIMEOUT_MS) {
        return { flagValue: "2h", ms: MAX_TIMEOUT_MS };
      }
      return { flagValue: `${n}${unit}`, ms: rawMs };
    }
  }
  throw new HeadlessAgyError(`Invalid timeout: ${JSON.stringify(raw)}`, "INVALID_TIMEOUT");
}

function assertNotFlagLike(name: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HeadlessAgyError(`${name} must be a non-empty string`, "INVALID_ARGUMENT");
  }
  if (value.startsWith("-") || value.includes("\0")) {
    throw new HeadlessAgyError(`${name} must not start with '-' or contain NUL`, "INVALID_ARGUMENT");
  }
}

function resolveConfinedDir(dir: string | undefined, workspaceRoot: string): string | undefined {
  if (dir === undefined) return undefined;
  assertNotFlagLike("dir", dir);
  const realRoot = realpathSync(workspaceRoot);
  const candidate = path.isAbsolute(dir) ? dir : path.resolve(realRoot, dir);
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    throw new HeadlessAgyError(`Directory does not exist: ${dir}`, "INVALID_DIR");
  }
  let stat;
  try {
    stat = statSync(realCandidate);
  } catch {
    throw new HeadlessAgyError(`Directory does not exist: ${dir}`, "INVALID_DIR");
  }
  if (!stat.isDirectory()) {
    throw new HeadlessAgyError(`Path is not a directory: ${dir}`, "INVALID_DIR");
  }
  const rel = path.relative(realRoot, realCandidate);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new HeadlessAgyError(
      `Directory escapes workspace root (${realRoot}): ${dir}`,
      "DIR_OUTSIDE_WORKSPACE",
    );
  }
  return realCandidate;
}

/**
 * Validates tool inputs and builds argv for unmodified `agy --input-format stream-json --output-format stream-json`.
 */
export function prepareHeadlessArgs(
  opts: HeadlessAgyOptions,
  workspaceRoot: string,
): {
  readonly args: string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly sandbox: boolean;
} {
  if (typeof opts.prompt !== "string" || opts.prompt.trim().length === 0) {
    throw new HeadlessAgyError("prompt must be a non-empty string", "INVALID_ARGUMENT");
  }
  assertNotFlagLike("model", opts.model);
  if (opts.effort !== undefined) {
    if (typeof opts.effort !== "string" || !VALID_EFFORTS.has(opts.effort)) {
      throw new HeadlessAgyError(`Invalid effort: ${String(opts.effort)}`, "INVALID_ARGUMENT");
    }
  }
  if (opts.mode !== undefined) {
    if (typeof opts.mode !== "string" || !VALID_MODES.has(opts.mode)) {
      throw new HeadlessAgyError(`Invalid mode: ${String(opts.mode)}`, "INVALID_ARGUMENT");
    }
  }
  let serializedSchema: string | undefined;
  if (opts.jsonSchema !== undefined) {
    if (typeof opts.jsonSchema === "string") {
      assertNotFlagLike("jsonSchema", opts.jsonSchema);
      serializedSchema = opts.jsonSchema;
    } else if (opts.jsonSchema && typeof opts.jsonSchema === "object" && !Array.isArray(opts.jsonSchema)) {
      serializedSchema = JSON.stringify(opts.jsonSchema);
    } else {
      throw new HeadlessAgyError("jsonSchema must be a string or JSON object", "INVALID_ARGUMENT");
    }
  }
  if (opts.disableSlashCommands !== undefined && typeof opts.disableSlashCommands !== "boolean") {
    throw new HeadlessAgyError("disableSlashCommands must be a boolean", "INVALID_ARGUMENT");
  }
  if (opts.continue === true && opts.conversation !== undefined) {
    throw new HeadlessAgyError("Pass either continue or conversation, not both", "INVALID_ARGUMENT");
  }
  if (opts.conversation !== undefined) {
    assertNotFlagLike("conversation", opts.conversation);
    if (!CONVERSATION_ID_RE.test(opts.conversation)) {
      throw new HeadlessAgyError("Invalid conversation ID", "INVALID_CONVERSATION_ID");
    }
  }
  if (opts.sandbox !== undefined && typeof opts.sandbox !== "boolean") {
    throw new HeadlessAgyError("sandbox must be a boolean", "INVALID_ARGUMENT");
  }
  if (opts.continue !== undefined && typeof opts.continue !== "boolean") {
    throw new HeadlessAgyError("continue must be a boolean", "INVALID_ARGUMENT");
  }

  const sandbox = opts.sandbox ?? opts.defaultSandbox ?? true;
  const disableSlashCommands = opts.disableSlashCommands ?? (opts.mode !== "plan");
  const { flagValue, ms } = normalizeTimeout(opts.timeout);
  const realRoot = realpathSync(workspaceRoot);
  const confinedDir = resolveConfinedDir(opts.dir, realRoot);
  const cwd = confinedDir ?? realRoot;

  const args: string[] = [
    "--print-timeout",
    flagValue,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  if (opts.mode) args.push("--mode", opts.mode);
  if (serializedSchema) args.push("--json-schema", serializedSchema);
  if (confinedDir) args.push("--add-dir", confinedDir);
  if (sandbox) args.push("--sandbox");
  if (disableSlashCommands) args.push("--disable-slash-commands");
  if (opts.continue === true) args.push("--continue");
  if (opts.conversation) args.push("--conversation", opts.conversation);

  return { args, cwd, timeoutMs: ms, sandbox };
}

function classifyError(errorBlob: string, exitCode: number): string {
  if (exitCode === 124 || exitCode === 143) return "TIMEOUT";
  const blob = errorBlob.toLowerCase();
  if (
    blob.includes("quota") ||
    blob.includes("rate limit") ||
    blob.includes("resource exhausted") ||
    blob.includes("resource_exhausted") ||
    blob.includes("429")
  ) {
    return "QUOTA_EXHAUSTED";
  }
  if (
    blob.includes("unauthenticated") ||
    blob.includes("unauthorized") ||
    blob.includes("sign in") ||
    blob.includes("authenticate") ||
    blob.includes("permission_denied") ||
    blob.includes("(code 403)")
  ) {
    return "AUTH_REQUIRED";
  }
  if (blob.includes("timed out") || blob.includes("deadline exceeded") || blob.includes("print-timeout")) {
    return "TIMEOUT";
  }
  if (blob.includes("not recognized as a known model") || blob.includes("available models")) {
    return "MODEL_NOT_FOUND";
  }
  return "AGY_FAILED";
}

function appendBounded(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer,
  maxBytes: number,
): { bytes: number; truncated: boolean } {
  if (currentBytes >= maxBytes) {
    return { bytes: currentBytes, truncated: true };
  }
  const room = maxBytes - currentBytes;
  if (chunk.byteLength <= room) {
    chunks.push(chunk);
    return { bytes: currentBytes + chunk.byteLength, truncated: false };
  }
  chunks.push(chunk.subarray(0, room));
  return { bytes: maxBytes, truncated: true };
}

function truncateText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end -= Math.max(1, Math.floor((Buffer.byteLength(text.slice(0, end), "utf8") - maxBytes) / 2));
  }
  return { text: text.slice(0, end), truncated: true };
}

/**
 * Executes unmodified `agy` in headless NDJSON stream-json mode with hidden Windows console, bounded streams, and AbortSignal handling.
 */
export async function runAgyHeadless(
  opts: HeadlessAgyOptions,
  workspaceRoot: string,
): Promise<HeadlessAgyResult> {
  const startedAt = Date.now();
  const { args, cwd, timeoutMs, sandbox } = prepareHeadlessArgs(opts, workspaceRoot);

  if (opts.cooldownCheck) {
    const activeCooldown = await opts.cooldownCheck(opts.model);
    if (activeCooldown) {
      const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000);
      return {
        content: `CIRCUIT_OPEN: Antigravity cooldown active (${secs}s remaining) (${scrubSecrets(activeCooldown.reason)}).`,
        metadata: {
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          sandbox,
          model: opts.model,
          error: true,
          code: "CIRCUIT_OPEN",
        },
      };
    }
  }

  let releaseSlot: () => void;
  try {
    releaseSlot = await acquireHeadlessSlot(
      opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
      opts.signal,
    );
  } catch (err) {
    const code = err instanceof HeadlessAgyError ? err.code : "CANCELLED";
    return {
      content: err instanceof Error ? err.message : "AGY_CANCELLED",
      metadata: {
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        sandbox,
        model: opts.model,
        error: true,
        code,
      },
    };
  }

  const env = buildAgySpawnEnv(opts.env ?? process.env);
  const binary = opts.command ?? resolveAgyBinary(env);
  const fullArgs = [...(opts.prefixArgs ?? []), ...args];

  try {
    return await new Promise<HeadlessAgyResult>((resolve) => {
      const child = spawn(binary, fullArgs, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
      });

      const stdoutDecoder = new StringDecoder("utf8");
      let lineBuf = "";
      let conversationId: string | undefined;
      let resultObj: any;
      let stepDeltaText = "";
      const fallbackLines: string[] = [];
      let fallbackBytes = 0;

      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;
      let truncatedStdout = false;
      let truncatedStderr = false;
      let timedOut = false;
      let cancelled = false;
      let settled = false;

      const finish = (result: HeadlessAgyResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (opts.signal && onAbort) {
          try {
            opts.signal.removeEventListener("abort", onAbort);
          } catch {}
        }
        resolve(result);
      };

      const processStdoutLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          if (fallbackBytes < MAX_STDOUT_BYTES) {
            fallbackLines.push(line);
            fallbackBytes += Buffer.byteLength(line, "utf8");
          } else {
            truncatedStdout = true;
          }
          return;
        }
        if (typeof parsed?.conversation_id === "string" && parsed.conversation_id) {
          conversationId = parsed.conversation_id;
        }
        if (parsed?.event === "step_update" && parsed.step_update) {
          const su = parsed.step_update;
          if (typeof su.conversation_id === "string" && su.conversation_id) {
            conversationId = su.conversation_id;
          }
          if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
            if (Buffer.byteLength(stepDeltaText, "utf8") < MAX_STDOUT_BYTES) {
              stepDeltaText += su.text_delta;
            } else {
              truncatedStdout = true;
            }
          }
          if (opts.onProgress) {
            void Promise.resolve(
              opts.onProgress({
                status: typeof su.state === "string" ? su.state : undefined,
                stepType: typeof su.step_type === "string" ? su.step_type : undefined,
                stepIndex: typeof su.step_index === "number" ? su.step_index : undefined,
              }),
            ).catch(() => {});
          }
        } else if (parsed?.event === "result" && parsed.result) {
          resultObj = parsed.result;
          if (typeof resultObj.conversation_id === "string" && resultObj.conversation_id) {
            conversationId = resultObj.conversation_id;
          }
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        void terminateProcessTree(child, 1500);
      }, timeoutMs + 5_000);
      timer.unref?.();

      const onAbort = () => {
        cancelled = true;
        void terminateProcessTree(child, 1500);
      };
      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdin.on("error", () => {});
      try {
        const inputEvent = JSON.stringify({
          event: "user",
          message: { content: opts.prompt },
        });
        child.stdin.write(`${inputEvent}\n`);
        child.stdin.end();
      } catch {}

      child.stdout.on("data", (chunk: Buffer) => {
        lineBuf += stdoutDecoder.write(chunk);
        if (lineBuf.length > MAX_STDOUT_LINE_BUFFER_BYTES) {
          lineBuf = lineBuf.slice(-MAX_STDOUT_BYTES);
          truncatedStdout = true;
        }
        let nl: number;
        while ((nl = lineBuf.indexOf("\n")) !== -1) {
          const line = lineBuf.slice(0, nl);
          lineBuf = lineBuf.slice(nl + 1);
          processStdoutLine(line);
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        const res = appendBounded(stderrChunks, stderrBytes, chunk, MAX_STDERR_BYTES);
        stderrBytes = res.bytes;
        if (res.truncated) truncatedStderr = true;
      });

      child.on("error", (err) => {
        const isNotFound = (err as NodeJS.ErrnoException)?.code === "ENOENT";
        const message = isNotFound ? new AgyNotFoundError(binary).message : err.message;
        finish({
          content: scrubSecrets(message),
          metadata: {
            exitCode: 1,
            durationMs: Date.now() - startedAt,
            sandbox,
            model: opts.model,
            error: true,
            code: isNotFound ? "AGY_NOT_FOUND" : "SPAWN_ERROR",
          },
        });
      });

      child.on("close", (code) => {
        lineBuf += stdoutDecoder.end();
        if (lineBuf.trim().length > 0) {
          processStdoutLine(lineBuf);
          lineBuf = "";
        }

        const exitCode = code ?? 1;
        const durationMs = Date.now() - startedAt;
        const rawResponse =
          typeof resultObj?.response === "string" && resultObj.response.length > 0
            ? resultObj.response
            : stepDeltaText || fallbackLines.join("\n");
        const boundedOut = truncateText(scrubSecrets(rawResponse.trim()), MAX_STDOUT_BYTES);
        if (boundedOut.truncated) truncatedStdout = true;
        const stdoutText = boundedOut.text;
        const resultErrorText =
          typeof resultObj?.error === "string" ? scrubSecrets(resultObj.error.trim()) : "";
        const stderrText = scrubSecrets(Buffer.concat(stderrChunks).toString("utf8").trim());
        const usage =
          resultObj?.usage && typeof resultObj.usage === "object"
            ? (resultObj.usage as Record<string, unknown>)
            : undefined;
        const structuredOutput = resultObj?.structured_output;

        if (cancelled) {
          finish({
            content: stdoutText ? `AGY_CANCELLED\n\n${stdoutText}` : "AGY_CANCELLED",
            metadata: {
              exitCode,
              durationMs,
              sandbox,
              model: opts.model,
              ...(conversationId ? { conversationId } : {}),
              error: true,
              code: "CANCELLED",
              truncatedStdout,
              truncatedStderr,
            },
          });
          return;
        }

        if (timedOut) {
          const timeoutMsg = stderrText || resultErrorText;
          opts.onUpstreamError?.(timeoutMsg, opts.model);
          finish({
            content: `AGY_TIMEOUT after ${durationMs}ms${timeoutMsg ? `\n\n${timeoutMsg}` : ""}`,
            metadata: {
              exitCode,
              durationMs,
              sandbox,
              model: opts.model,
              ...(conversationId ? { conversationId } : {}),
              error: true,
              code: "TIMEOUT",
              truncatedStdout,
              truncatedStderr,
            },
          });
          return;
        }

        const isResultError = resultObj?.status === "ERROR";
        if (exitCode !== 0 || isResultError) {
          const errBlob = [resultErrorText, stderrText, stdoutText].filter(Boolean).join("\n\n");
          const errorCode = classifyError(errBlob, exitCode);
          opts.onUpstreamError?.(errBlob, opts.model);
          finish({
            content: `${errorCode} (exit ${exitCode})${errBlob ? `\n\n${errBlob}` : ""}`,
            metadata: {
              exitCode,
              durationMs,
              sandbox,
              model: opts.model,
              ...(conversationId ? { conversationId } : {}),
              ...(usage ? { usage } : {}),
              error: true,
              code: errorCode,
              truncatedStdout,
              truncatedStderr,
            },
          });
          return;
        }

        const warnings = stderrText ? [stderrText] : undefined;
        const deniedActions =
          Array.isArray(resultObj?.denied_actions) && resultObj.denied_actions.length > 0
            ? (resultObj.denied_actions as ReadonlyArray<Record<string, unknown>>)
            : undefined;
        const usageLine = usage
          ? `tokens: in=${usage.input_tokens ?? 0} out=${usage.output_tokens ?? 0} thinking=${usage.thinking_tokens ?? 0} cache_read=${usage.cache_read_tokens ?? 0}`
          : "";
        const deniedLine = deniedActions
          ? `denied_actions: ${deniedActions
              .map((d) => String(d?.display_name ?? d?.action ?? "unknown"))
              .join(", ")}`
          : "";
        const header = [
          "## agy result",
          opts.model ? `model: ${opts.model}` : "",
          conversationId ? `conversation_id: ${conversationId}` : "",
          `duration: ${durationMs}ms`,
          `sandbox: ${sandbox}`,
          usageLine,
          deniedLine,
          truncatedStdout ? "truncated: true" : "",
        ]
          .filter(Boolean)
          .join("\n");

        const body =
          stdoutText ||
          (structuredOutput !== undefined ? JSON.stringify(structuredOutput, null, 2) : "(no output)");
        const warningsSection = warnings ? `\n\n### Warnings\n${warnings.join("\n")}` : "";

        finish({
          content: `${header}\n\n${body}${warningsSection}`,
          metadata: {
            exitCode: 0,
            durationMs,
            sandbox,
            model: opts.model,
            ...(conversationId ? { conversationId } : {}),
            ...(usage ? { usage } : {}),
            ...(structuredOutput !== undefined ? { structuredOutput } : {}),
            ...(deniedActions ? { deniedActions } : {}),
            ...(warnings ? { warnings } : {}),
            truncatedStdout,
            truncatedStderr,
          },
        });
      });
    });
  } finally {
    releaseSlot();
  }
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function formatQuotaReset(resetTime: unknown, remainingFraction: number, nowMs: number): string {
  if (typeof resetTime !== "string" || !resetTime.trim()) {
    return remainingFraction >= 1 ? "Full (not started)" : "-";
  }
  const ts = Date.parse(resetTime.trim());
  if (!Number.isFinite(ts) || ts <= 0) {
    return remainingFraction >= 1 ? "Full (not started)" : "-";
  }
  const utc = `${new Date(ts).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const diffMs = ts - nowMs;
  if (diffMs <= 0) {
    return `now (${utc})`;
  }
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const mins = totalMinutes % 60;
  const rel =
    days > 0
      ? `in ${days}d ${hours}h`
      : hours > 0
        ? `in ${hours}h ${mins}m`
        : `in ${mins}m`;
  return `${rel} (${utc})`;
}

/**
 * Formats the JSON or fallback TSV output from `agy usage --json` into Markdown.
 */
export function formatAgyQuota(rawOutput: string, nowMs = Date.now()): string {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    return "No quota information returned by `agy usage`.";
  }

  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return scrubSecrets(trimmed);
  }

  const groups = parsed?.command?.data?.groups;
  if (Array.isArray(groups) && groups.length > 0) {
    const sections: string[] = ["## Antigravity Quota"];
    for (const group of groups) {
      const groupName = String(group?.name ?? "Models");
      sections.push("", `### ${groupName}`);
      if (typeof group?.description === "string" && group.description.trim()) {
        const cleanDesc = group.description
          .trim()
          .replace(/^Models within this group:\s*/i, "Models: ");
        sections.push(`_${cleanDesc}_`);
      }
      const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
      if (buckets.length === 0) {
        sections.push("No quota buckets reported for this group.");
        continue;
      }
      sections.push("", "| Window | Remaining | Bar | Resets |", "| --- | ---: | --- | --- |");
      for (const bucket of buckets) {
        const rawFrac =
          typeof bucket?.remaining_fraction === "number" &&
          Number.isFinite(bucket.remaining_fraction)
            ? bucket.remaining_fraction
            : 0;
        const clamped = Math.max(0, Math.min(1, rawFrac));
        const pct = `${Math.round(clamped * 100)}%`;
        const filled = Math.round(clamped * 10);
        const bar = `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
        const rawLabel = String(bucket?.name ?? bucket?.window ?? bucket?.id ?? "Limit");
        const label = rawLabel.replace(/\s+Remaining$/i, "") || rawLabel;
        const resetStr = formatQuotaReset(bucket?.reset_time, clamped, nowMs);
        sections.push(
          `| ${escapeMarkdownCell(label)} | ${pct} | \`${bar}\` | ${escapeMarkdownCell(resetStr)} |`,
        );
      }
    }
    return scrubSecrets(sections.join("\n"));
  }

  if (typeof parsed?.response === "string" && parsed.response.trim()) {
    const tsvRows = parsed.response
      .trim()
      .split(/\r?\n/)
      .map((line: string) => line.split("\t"))
      .filter((cols: string[]) => cols.length >= 3);
    if (tsvRows.length > 0) {
      const lines = [
        "## Antigravity Quota",
        "",
        "| Group | Window | Remaining | Resets |",
        "| --- | --- | ---: | --- |",
      ];
      for (const cols of tsvRows) {
        const [group, win, pct, reset] = cols;
        const parsedPct = Number.parseFloat(String(pct).replace("%", ""));
        const frac = Number.isFinite(parsedPct) ? parsedPct / 100 : 0;
        const resetStr = reset ? formatQuotaReset(reset, frac, nowMs) : "-";
        lines.push(
          `| ${escapeMarkdownCell(group ?? "")} | ${escapeMarkdownCell((win ?? "").replace(/\s+Remaining$/i, ""))} | ${escapeMarkdownCell(pct ?? "")} | ${escapeMarkdownCell(resetStr)} |`,
        );
      }
      return scrubSecrets(lines.join("\n"));
    }
    return scrubSecrets(parsed.response.trim());
  }

  return scrubSecrets(trimmed);
}

/**
 * Runs `agy usage --json` and returns a formatted Markdown quota summary.
 */
export async function fetchAgyQuota(options?: {
  readonly authMethod?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}): Promise<string> {
  const binary = resolveAgyBinary(process.env);
  const env = buildAgySpawnEnv(process.env, process.platform, options?.authMethod);
  const timeoutMs = options?.timeoutMs ?? 60_000;

  return new Promise<string>((resolve, reject) => {
    execFile(
      binary,
      ["usage", "--json"],
      {
        cwd: options?.cwd,
        env,
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT") {
            reject(new AgyNotFoundError(binary));
            return;
          }
          const stderrTail = scrubSecrets(String(stderr ?? "").trim().slice(-600));
          const detail = (err as { killed?: boolean }).killed
            ? `agy usage --json timed out after ${timeoutMs}ms`
            : scrubSecrets(err.message);
          reject(new Error(stderrTail ? `${detail}\n${stderrTail}` : detail));
          return;
        }
        resolve(formatAgyQuota(String(stdout ?? "")));
      },
    );
  });
}
