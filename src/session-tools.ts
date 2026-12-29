import type { AcpPermissionRequestParams, AcpSessionUpdate } from "./acp-client.js";
import { scrubSecrets } from "./binary.js";
import { isSensitiveResource } from "./security.mjs";
import { canonicalizePluginMcpToolName, isCodeModeToolName } from "./session-permissions.js";

export const GENERIC_CALL_MCP_TITLE_RE = /^(?:run\s+)?call[_\s-]?mcp[_\s-]?tool$/i;
export const QUESTION_TOOL_DISPLAY_NAME = "ask question";
export const SUPPRESSED_ACP_UI_TOOLS = new Set(["update_focus"]);
export const DEFAULT_TOOL_INPUT_MAX_CHARS = 8_192;
export const TOOL_OUTPUT_MAX_CHARS = 65_536;

export function unwrapLazyMcpToolCall(rawName: string, rawInput: unknown): { readonly effectiveName: string; readonly effectiveInput: unknown; readonly unwrapped: boolean } {
  if (rawName.trim().toLowerCase() !== "call_mcp_tool" || !rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return { effectiveName: rawName, effectiveInput: rawInput, unwrapped: false };
  }
  const obj = rawInput as Record<string, unknown>;
  const server = canonicalizePluginMcpToolName(typeof obj.ServerName === "string" ? obj.ServerName : "");
  const tool = typeof obj.ToolName === "string" ? obj.ToolName.trim() : "";
  if (!server || !tool) return { effectiveName: rawName, effectiveInput: rawInput, unwrapped: false };
  return { effectiveName: `mcp_${server}_${tool}`, effectiveInput: obj.Arguments ?? {}, unwrapped: true };
}

const BUILTIN_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  run_command: "shell", read_file: "read", view_file: "read", view_file_outline: "read", view_code_item: "read",
  grep_search: "grep", find_by_name: "glob", list_dir: "glob", edit_file: "edit", replace_file_content: "edit",
  multi_replace_file_content: "edit", write_file: "write", write_to_file: "write", search_web: "websearch",
  read_url_content: "webfetch", ask_question: QUESTION_TOOL_DISPLAY_NAME, update_steps: "steps", exit_plan_mode: "plan handoff",
  "mcp_opencode-subagent_run": "subagent",
  "mcp_opencode-subagent_cancel": "subagent cancel",
  "mcp_opencode-skill_load": "skill", "mcp_opencode-skill_list": "skill list",
  "mcp_opencode-worktree_worktree_list": "worktree list", "mcp_opencode-worktree_worktree_create": "worktree create",
  "mcp_opencode-worktree_worktree_remove": "worktree remove", "mcp_opencode-worktree_session_move": "session move",
};
const KIND_DISPLAY_NAMES: Readonly<Record<string, string>> = { execute: "shell", read: "read", edit: "edit", search: "grep", fetch: "webfetch" };
const toWords = (raw: string) => raw.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

export function normalizeToolDisplayName(rawName: string, kind?: string): string {
  const trimmed = canonicalizePluginMcpToolName(rawName);
  const kindKey = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if (!trimmed) return (kindKey && Object.hasOwn(KIND_DISPLAY_NAMES, kindKey) ? KIND_DISPLAY_NAMES[kindKey] : undefined) || "tool";
  const lower = trimmed.toLowerCase();
  if (isCodeModeToolName(trimmed, true)) return "execute";
  if (Object.hasOwn(BUILTIN_DISPLAY_NAMES, lower)) return BUILTIN_DISPLAY_NAMES[lower];
  if (lower.startsWith("mcp_")) {
    const rest = trimmed.slice(4), sep = rest.indexOf("_");
    if (sep > 0 && sep < rest.length - 1) {
      const server = rest.slice(0, sep).trim(), tool = rest.slice(sep + 1).trim();
      if (server && tool) return `${server}.${tool}`;
    }
  }
  return toWords(trimmed) || "tool";
}

export function mapCodeModeInnerToolName(rawTool: string): string {
  const tool = rawTool.trim();
  switch (tool) {
    case "read": return "read";
    case "glob": return "glob";
    case "grep": return "grep";
    case "webfetch":
    case "fetch": return "webfetch";
    case "opencode.websearch": return "websearch";
    case "search": return "codemode_search";
    default: break;
  }
  if (tool.includes(".")) return tool;
  return tool ? `code.${tool}` : "code.tool";
}

type NormalizedStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";
export interface NormalizedStep { readonly title: string; readonly status: NormalizedStepStatus; }
type NormalizedTodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
interface NormalizedTodo { readonly content: string; readonly status: NormalizedTodoStatus; }

const STEP_ALIASES: Record<string, NormalizedStepStatus> = {
  done: "done", completed: "done", complete: "done", in_progress: "in_progress", "in-progress": "in_progress",
  inprogress: "in_progress", running: "in_progress", active: "in_progress", skipped: "skipped", cancelled: "skipped", canceled: "skipped", failed: "failed", error: "failed",
};
const STEP_GLYPHS: Record<NormalizedStepStatus, string> = { done: "[x]", in_progress: "[~]", pending: "[ ]", skipped: "[-]", failed: "[!]" };
const TODO_MAP: Record<NormalizedStepStatus, NormalizedTodoStatus> = { done: "completed", in_progress: "in_progress", pending: "pending", skipped: "cancelled", failed: "cancelled" };

export function extractStepsFromPayload(raw: unknown): NormalizedStep[] | undefined {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const rawList = Array.isArray(raw) ? raw : Array.isArray(obj?.steps) ? obj.steps : Array.isArray(obj?.entries) ? obj.entries : undefined;
  if (!rawList) return undefined;
  const steps: NormalizedStep[] = [];
  for (const item of rawList) {
    if (steps.length >= 50 || !item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>, rawT = typeof rec.title === "string" ? rec.title : typeof rec.content === "string" ? rec.content : "";
    const title = scrubSecrets(rawT).replace(/\s+/g, " ").trim().slice(0, 200);
    const statusKey = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "";
    if (title) steps.push({ title, status: (statusKey && Object.hasOwn(STEP_ALIASES, statusKey) ? STEP_ALIASES[statusKey] : undefined) || "pending" });
  }
  return steps;
}

export const stepsSignature = (steps: readonly NormalizedStep[]): string => JSON.stringify(steps);
export const formatStepsChecklist = (steps: readonly NormalizedStep[]): string => steps.map((s) => `${STEP_GLYPHS[s.status]} ${s.title}`).join("\n");
export const toOpenCodeTodos = (steps: readonly NormalizedStep[]): NormalizedTodo[] =>
  steps.map((s) => ({ content: s.status === "failed" && !s.title.startsWith("[failed] ") ? `[failed] ${s.title}` : s.title, status: TODO_MAP[s.status] }));

export function formatStepsTitle(steps: readonly NormalizedStep[]): string {
  if (steps.length === 0) return "Steps";
  const total = steps.length, active = steps.map((step, i) => ({ step, num: i + 1 })).filter((x) => x.step.status === "in_progress");
  const done = steps.filter((s) => s.status === "done").length, skip = steps.filter((s) => s.status === "skipped").length;
  const failed = steps.find((s) => s.status === "failed"), pending = steps.find((s) => s.status === "pending");
  const raw = active.length === 1 ? `${active[0].num}/${total} · ${active[0].step.title}`
    : active.length > 1 ? `${done}/${total} done · ${active.length} active: ${active.map((x) => x.step.title).join(", ")}`
      : failed ? `${done}/${total} done · Failed: ${failed.title}`
        : done + skip === total ? (skip > 0 ? `${done}/${total} done (${skip} skipped)` : `${done}/${total} · All steps done`)
          : `${done}/${total} done${pending ? ` · Next: ${pending.title}` : ""}`;
  return scrubSecrets(raw).slice(0, 120);
}

const strField = (obj: Record<string, unknown> | undefined, key: string) => typeof obj?.[key] === "string" ? (obj[key] as string).trim() : "";
const cap120 = (s: string) => scrubSecrets(s).slice(0, 120);
const MCP_STATIC_TITLES: Record<string, string> = { "skill list": "List OpenCode skills", "worktree list": "List OpenCode worktrees" };

export function deriveCodeModeSummary(code: string): string | undefined {
  const firstLine = code.trimStart().split(/\r?\n/, 1)[0] ?? "";
  const comment = /^\s*\/\/\s*(.+)$/.exec(firstLine)?.[1]?.trim();
  if (comment) return cap120(comment);
  const calls: string[] = [];
  const seen = new Set<string>();
  for (const m of code.matchAll(/\btools(?:\.([A-Za-z0-9_]+)|\[["']([A-Za-z0-9_.-]+)["']\])/g)) {
    const v = m[1] ?? m[2];
    if (!v || seen.has(v)) continue;
    seen.add(v);
    calls.push(v);
    if (calls.length >= 4) break;
  }
  if (calls.length < 4 && /\bsearch\s*\(/.test(code) && !seen.has("search")) calls.push("search");
  if (calls.length < 4 && /\bfetch\s*\(/.test(code) && !seen.has("fetch")) calls.push("fetch");
  return calls.length > 0 ? cap120(calls.join(" + ")) : undefined;
}

export function deriveToolTitle(update: AcpSessionUpdate, fallbackName: string, isCodeMode = false, codeModeSummary?: string | null): string {
  const raw = update.rawInput ?? update.args, rawObj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const rawTitle = typeof update.title === "string" ? update.title.trim() : "";
  if (fallbackName === "plan handoff" && (!rawTitle || /^(?:run\s+)?exit_plan_mode$/i.test(rawTitle))) return "Hand off plan to execution";

  if (!rawTitle || GENERIC_CALL_MCP_TITLE_RE.test(rawTitle) || rawTitle.toLowerCase() === fallbackName.toLowerCase()) {
    if (Object.hasOwn(MCP_STATIC_TITLES, fallbackName)) return MCP_STATIC_TITLES[fallbackName];
    if (fallbackName === "skill" && strField(rawObj, "id")) return cap120(strField(rawObj, "file") ? `${strField(rawObj, "id")} (${strField(rawObj, "file")})` : strField(rawObj, "id"));
    if (fallbackName === "worktree create") {
      const label = strField(rawObj, "name") || strField(rawObj, "branch") || strField(rawObj, "directory");
      return label ? cap120(`Create worktree ${label}`) : "Create worktree";
    }
    if (fallbackName === "worktree remove") return strField(rawObj, "directory") ? cap120(`Remove worktree ${strField(rawObj, "directory")}`) : "Remove worktree";
    if (fallbackName === "session move") return strField(rawObj, "directory") ? cap120(`Move session to ${strField(rawObj, "directory")}`) : "Move session";
    if (fallbackName === "subagent" && strField(rawObj, "description")) return cap120(strField(rawObj, "description"));
  }
  if (isCodeMode && (!rawTitle || /^(?:code|execute|code_mode|mcp_code_execute|Code Mode)$/i.test(canonicalizePluginMcpToolName(rawTitle))) && typeof rawObj?.code === "string") {
    const summary = codeModeSummary === undefined ? deriveCodeModeSummary(rawObj.code) : codeModeSummary ?? undefined;
    if (summary) return summary;
  }
  const rawName = typeof update.name === "string" ? update.name.trim() : "", rawSummary = strField(rawObj, "toolSummary");
  const isGeneric = !rawTitle || (rawName.length > 0 && (rawTitle.toLowerCase() === rawName.toLowerCase() || rawTitle.toLowerCase() === `run ${rawName.toLowerCase()}`));
  if (rawSummary && isGeneric) return cap120(rawSummary);
  if (rawTitle) return cap120(rawTitle);
  if (rawSummary) return cap120(rawSummary);
  for (const key of ["CommandLine", "command", "TargetFile", "AbsolutePath", "path", "Query", "url"]) {
    const val = strField(rawObj, key);
    if (val) return cap120(val);
  }
  const firstLoc = Array.isArray(update.locations) ? (update.locations[0] as { path?: unknown } | undefined)?.path : undefined;
  return typeof firstLoc === "string" && firstLoc.trim() ? cap120(firstLoc.trim()) : fallbackName;
}

const INPUT_MOVES: Record<string, ReadonlyArray<readonly [string, readonly string[]]>> = {
  shell: [["command", ["CommandLine"]], ["workdir", ["Cwd"]]],
  read: [["path", ["Path", "TargetFile", "AbsolutePath"]], ["offset", ["StartLine"]]],
  grep: [["pattern", ["Query"]], ["path", ["SearchPath", "Path"]]],
  glob: [["pattern", ["Pattern"]], ["path", ["SearchDirectory", "DirectoryPath", "Path"]]],
  edit: [["path", ["Path", "TargetFile", "AbsolutePath"]], ["oldString", ["Target", "TargetContent"]], ["newString", ["Replacement", "ReplacementContent"]]],
  write: [["path", ["Path", "TargetFile", "AbsolutePath"]], ["content", ["Content", "CodeContent"]]],
  webfetch: [["url", ["Url"]]],
  websearch: [["query", ["Query"]]],
};
const DEFAULT_INPUT_MOVES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["command", ["CommandLine"]], ["path", ["Path", "TargetFile", "AbsolutePath"]], ["query", ["Query"]], ["url", ["Url"]],
];
const INPUT_DELETES: Record<string, readonly string[]> = {
  shell: ["IsDaemon", "WaitMsBeforeAsync", "NotificationTimeoutSeconds", "BypassSandbox", "SafeToAutoRun"],
  read: ["EndLine"], edit: ["AllowMultiple"], write: ["Overwrite", "EmptyFile"],
};

export function normalizeToolInput(raw: unknown, displayName?: string, codeModeSummary?: string | null): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>, out: Record<string, unknown> = { ...obj }, summary = strField(obj, "toolSummary");
  delete out.toolSummary;
  const moves = displayName && Object.hasOwn(INPUT_MOVES, displayName) ? INPUT_MOVES[displayName] : DEFAULT_INPUT_MOVES;
  for (const [target, sources] of moves) {
    let chosen: unknown;
    for (const k of sources) { if (chosen === undefined && obj[k] !== undefined) chosen = obj[k]; delete out[k]; }
    if (out[target] === undefined && chosen !== undefined) out[target] = chosen;
  }
  if (displayName === "shell" && obj.IsDaemon === true && out.background === undefined) out.background = true;
  if (displayName === "read" && out.limit === undefined && typeof obj.EndLine === "number" && Number.isFinite(obj.EndLine)) {
    out.limit = typeof obj.StartLine === "number" && Number.isFinite(obj.StartLine) ? Math.max(1, obj.EndLine - obj.StartLine + 1) : obj.EndLine;
  }
  if (displayName === "grep" && out.include === undefined) {
    const inc = typeof obj.Includes === "string" ? obj.Includes.trim() : Array.isArray(obj.Includes) && obj.Includes.length === 1 && typeof obj.Includes[0] === "string" ? obj.Includes[0].trim() : "";
    if (inc) { out.include = inc; delete out.Includes; }
  }
  for (const k of displayName && Object.hasOwn(INPUT_DELETES, displayName) ? INPUT_DELETES[displayName] : []) delete out[k];
  if (displayName === "execute") {
    if (out.description === undefined && summary) out.description = summary;
    if (out.description === undefined && typeof out.code === "string") {
      const derivedSummary = codeModeSummary === undefined ? deriveCodeModeSummary(out.code) : codeModeSummary ?? undefined;
      if (derivedSummary) out.description = derivedSummary;
    }
    return {
      ...(typeof out.code === "string" ? { code: out.code } : {}),
      ...(out.description !== undefined ? { description: out.description } : {}),
      ...(obj.background === true ? { background: true } : {}),
      ...(typeof obj.timeout === "number" && Number.isFinite(obj.timeout) ? { timeout: obj.timeout } : {}),
    };
  }
  if (summary && out.description === undefined) out.description = summary;
  return out;
}

const SCRUB_BOUNDARY_MARGIN_CHARS = 32_768;
const SCRUB_HEAD_TAIL_THRESHOLD = TOOL_OUTPUT_MAX_CHARS + 65_536;
const HALF_OUTPUT_MAX_CHARS = Math.floor(TOOL_OUTPUT_MAX_CHARS / 2);

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

function safeHeadEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= text.length) return text.length;
  return isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end)) ? end - 1 : end;
}

function safeTailStart(text: string, start: number): number {
  if (start <= 0) return 0;
  if (start >= text.length) return text.length;
  return isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1)) ? start + 1 : start;
}

function formatTruncationMarker(omitted: number): string {
  return `\n...[truncated ${omitted} chars by agy-client at ${TOOL_OUTPUT_MAX_CHARS} chars]...\n`;
}

function fitHeadTailWithMarker(head: string, tail: string, extraOmitted: number, singleSource: boolean): string {
  const headLenTotal = head.length, tailLenTotal = tail.length;
  const headEndAt = (len: number) => safeHeadEnd(head, len), tailStartAt = (offset: number) => safeTailStart(tail, offset);
  const computeOmitted = (he: number, ts: number) => (singleSource ? Math.max(0, ts - he) : extraOmitted + (headLenTotal - he) + ts);
  const layout = (markerLen: number, fill: boolean) => {
    const budget = Math.max(0, TOOL_OUTPUT_MAX_CHARS - markerLen), headLen = Math.min(headLenTotal, Math.floor(budget / 2));
    const headEnd = headEndAt(headLen);
    if (!fill) return { headEnd, tailStart: tailStartAt(tailLenTotal - Math.min(tailLenTotal, budget - headEnd)) };
    const tailLen = Math.min(tailLenTotal, budget - headLen);
    return { headEnd: headEndAt(!singleSource && headLen + tailLen < budget ? Math.min(headLenTotal, budget - tailLen) : headLen), tailStart: tailStartAt(tailLenTotal - tailLen) };
  };
  const render = (headEnd: number, marker: string, tailStart: number) => `${head.slice(0, headEnd)}${marker}${tail.slice(tailStart)}`;
  let omitted = Math.max(0, extraOmitted + headLenTotal + tailLenTotal - TOOL_OUTPUT_MAX_CHARS), marker = formatTruncationMarker(omitted);
  for (let i = 0; i < 6; i++) {
    const { headEnd, tailStart } = layout(marker.length, true);
    const nextOmitted = computeOmitted(headEnd, tailStart), nextMarker = formatTruncationMarker(nextOmitted);
    if (nextOmitted === omitted && nextMarker.length === marker.length &&
      headEnd + nextMarker.length + (tailLenTotal - tailStart) <= TOOL_OUTPUT_MAX_CHARS) return render(headEnd, nextMarker, tailStart);
    omitted = nextOmitted;
    marker = nextMarker;
  }
  const { headEnd, tailStart } = layout(marker.length, false);
  const out = render(headEnd, formatTruncationMarker(computeOmitted(headEnd, tailStart)), tailStart);
  if (out.length <= TOOL_OUTPUT_MAX_CHARS) return out;
  const trimmedHeadEnd = headEndAt(Math.max(0, headEnd - (out.length - TOOL_OUTPUT_MAX_CHARS)));
  const result = render(trimmedHeadEnd, formatTruncationMarker(computeOmitted(trimmedHeadEnd, tailStart)), tailStart);
  return singleSource ? result : result.slice(0, TOOL_OUTPUT_MAX_CHARS);
}

export function joinHeadTailWithCap(head: string, tail: string, extraOmitted = 0): string {
  return fitHeadTailWithMarker(head, tail, extraOmitted, false);
}

export function truncateToolOutput(text: string): string {
  return text.length <= TOOL_OUTPUT_MAX_CHARS ? text : fitHeadTailWithMarker(text, text, -text.length, true);
}

export function scrubAndTruncateToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_MAX_CHARS) {
    const scrubbed = scrubSecrets(text);
    return scrubbed.length <= TOOL_OUTPUT_MAX_CHARS ? scrubbed : truncateToolOutput(scrubbed);
  }
  if (text.length <= SCRUB_HEAD_TAIL_THRESHOLD) return truncateToolOutput(scrubSecrets(text));
  const headEnd = safeHeadEnd(text, HALF_OUTPUT_MAX_CHARS + SCRUB_BOUNDARY_MARGIN_CHARS);
  const tailStart = safeTailStart(text, text.length - (HALF_OUTPUT_MAX_CHARS + SCRUB_BOUNDARY_MARGIN_CHARS));
  const head = scrubSecrets(text.slice(0, headEnd));
  const tail = scrubSecrets(text.slice(tailStart));
  return joinHeadTailWithCap(head, tail, Math.max(0, tailStart - headEnd));
}

export function buildCodeModeInstructionBlock(proxiedNames: readonly string[], openCodeTools: readonly string[] = []): string {
  const oc = openCodeTools.length > 0 ? ` Read-only OpenCode tools are available under \`tools.opencode\` (${openCodeTools.map((t) => `tools.opencode.${t}`).join(", ")}).` : "";
  const ws = openCodeTools.includes("websearch") ? " For web search, use tools.opencode.websearch inside execute for multi-query or search-then-fetch scripts, and native search_web for quick single lookups." : "";
  const px = proxiedNames.length > 0 ? ` It also reaches connected OpenCode MCP and plugin tool namespaces (${proxiedNames.join(", ")}).` : "";
  return `Prefer the \`code\` MCP server's \`execute\` tool for read-only discovery (tools.glob, tools.grep, tools.read for 2+ files or large-file filtering, tools.webfetch / global fetch(url, init?)).${oc}${ws}${px} Use await search({ query?, server?, namespace?, tool?, includeSchema?, offset?, limit? }) for built-in ("builtin"), OpenCode ("opencode"), and proxied tools, then await tools.<server>.<tool>(args). Send plain JavaScript without markdown code fences or JSON wrappers. Batch independent calls with Promise.allSettled; return a compact summary (target under 9 KB inline). If a large web/MCP result is truncated to a file, read it with native read_file (line ranges or ByteOffset) before re-running. \`execute\` takes \`timeout\` (ms, default 120000; expiry continues in the background) and \`background: true\`. Background jobs notify via <background-result kind="codemode">, can be awaited with \`wait({ jobId?, timeoutMs? })\` (suppressing the duplicate notification), or stopped with \`cancel({ jobId })\`. Do not poll, sleep, or re-run. No timers (setTimeout) or eval. Use native read for one small file and native shell for external binaries or file-modifying commands.`;
}

function mapStrings(value: unknown, fn: (s: string) => string, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return fn(value);
  if (!value || typeof value !== "object") return value;
  if (depth >= 32 || seen.has(value)) return "[truncated]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let out: unknown[] | undefined;
      for (let i = 0; i < value.length; i++) {
        const next = mapStrings(value[i], fn, depth + 1, seen);
        if (next !== value[i] && !out) out = value.slice();
        if (out) out[i] = next;
      }
      return out ?? value;
    }
    const entries = Object.entries(value as Record<string, unknown>);
    let out: Array<[string, unknown]> | undefined;
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i];
      const mappedKey = fn(k);
      const next = mapStrings(v, fn, depth + 1, seen);
      if (!out && (mappedKey !== k || next !== v)) out = entries.slice(0, i);
      if (out) out.push([mappedKey, next]);
    }
    return out ? Object.fromEntries(out) : value;
  } finally {
    seen.delete(value);
  }
}

/** Scrubs secrets across a structured value while bounding oversized strings via head+tail pre-capping. */
export const scrubUnknownValueBounded = (value: unknown): unknown => mapStrings(value, scrubAndTruncateToolOutput);

function preCapStringForScrub(value: string, cap: number): string {
  const limit = cap + SCRUB_BOUNDARY_MARGIN_CHARS;
  if (value.length <= limit) return value;
  return `${value.slice(0, safeHeadEnd(value, limit))}...[truncated]`;
}

function appendTruncSuffix(text: string, maxChars: number, suffix: string, force = false): string {
  if (!force && text.length <= maxChars) return text;
  const bodyLimit = Math.max(0, maxChars - suffix.length);
  return `${text.length > bodyLimit ? text.slice(0, safeHeadEnd(text, bodyLimit)) : text}${suffix}`;
}

export function serializeCappedToolInput(normalized: unknown, options?: { readonly scrub?: boolean; readonly maxChars?: number }): string {
  const max = Math.max(0, Math.trunc(options?.maxChars ?? DEFAULT_TOOL_INPUT_MAX_CHARS));
  const shouldScrub = options?.scrub ?? true;
  const input = normalized ?? {};
  const initial = JSON.stringify(input) ?? "{}";
  if (initial.length <= max && (!shouldScrub || scrubSecrets(initial) === initial)) return initial;
  let current: unknown = shouldScrub ? mapStrings(input, (s) => scrubSecrets(preCapStringForScrub(s, max))) : input;
  let raw = shouldScrub ? (JSON.stringify(current) ?? "{}") : initial;
  if (raw.length <= max) return raw;
  const capTo = (cap: number) => mapStrings(current, (s) => appendTruncSuffix(s, cap, "...[truncated]"));
  const firstCap = Math.max(256, Math.min(4_096, Math.floor(max * 0.75)));
  current = capTo(firstCap);
  let json = JSON.stringify(current) ?? "{}";
  if (json.length <= max) return json;
  const nextCap = Math.max(64, Math.floor(firstCap * (max / json.length) * 0.75));
  if (nextCap < firstCap) {
    current = capTo(nextCap);
    json = JSON.stringify(current) ?? "{}";
    if (json.length <= max) return json;
  }
  raw = json;
  let pLen = Math.max(0, Math.min(raw.length, max - 32)), out = JSON.stringify({ truncated: true, preview: raw.slice(0, pLen) });
  while (out.length > max && pLen > 0) out = JSON.stringify({ truncated: true, preview: raw.slice(0, (pLen = Math.max(0, pLen - Math.max(1, out.length - max)))) });
  if (out.length <= max) return out;
  const marker = JSON.stringify({ truncated: true });
  return marker.length <= max ? marker : max >= 2 ? "{}" : "";
}

function parseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const t = value.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return undefined;
  try { const p = JSON.parse(t); return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : undefined; } catch { return undefined; }
}

const truthyString = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
const formatLocationSuffix = (value: unknown): string => {
  const loc = parseJsonRecord(value);
  return loc && typeof loc.line === "number" && Number.isFinite(loc.line) && typeof loc.column === "number" && Number.isFinite(loc.column) ? ` (line ${loc.line}, col ${loc.column})` : "";
};
const collectSuggestions = (value: unknown): string[] => Array.isArray(value) ? value.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 20) : [];

function formatCodeModeWarnings(rawWarnings: unknown): string {
  if (!Array.isArray(rawWarnings)) return "";
  const lines = rawWarnings.slice(0, 20).flatMap((entry) => {
    if (typeof entry === "string") { const text = scrubSecrets(entry).trim(); return text ? [`- ${text.slice(0, 1_000)}`] : []; }
    const record = parseJsonRecord(entry);
    if (!record) return [];
    const kind = scrubSecrets(strField(record, "kind")), message = scrubSecrets(strField(record, "message"));
    if (!kind && !message) return [];
    const suggestions = collectSuggestions(record.suggestions).map((s) => scrubSecrets(s));
    const suggestionText = suggestions.length > 0 ? ` Suggestions: ${suggestions.join(", ")}`.slice(0, 4_096) : "";
    return [`- ${kind ? `[${kind}] ` : ""}${message.slice(0, 1_000)}${formatLocationSuffix(record.location)}${suggestionText}`.trim()];
  });
  return lines.length > 0 ? `Warnings:\n${lines.join("\n")}` : "";
}

function capTextBudget(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const half = Math.max(0, Math.floor((budget - 20) / 2));
  return `${text.slice(0, safeHeadEnd(text, half))}\n...[truncated]\n${text.slice(safeTailStart(text, text.length - half))}`;
}

const formatCodeModeLogs = (rawLogs: unknown, truncated: boolean): string => {
  const all = Array.isArray(rawLogs) ? rawLogs.filter((s): s is string => typeof s === "string") : [], logs = all.slice(0, 200);
  return logs.length > 0 || truncated ? `Logs:\n${capTextBudget(scrubSecrets(logs.join("\n")), 16_384)}${all.length > 200 || truncated ? "\n...[logs truncated]" : ""}` : "";
};

const formatCallLine = (tool: string, status: string, durationMs: number | undefined, error: string | undefined): string =>
  `- ${tool} (${status}${durationMs !== undefined ? `, ${durationMs}ms` : ""}${error ? `: ${error}` : ""})`;

export function formatCodeModeToolOutput(raw: unknown, isError = false): string {
  const obj = parseJsonRecord(raw);
  if (obj) {
    const error = typeof obj.error === "string" ? obj.error : undefined;
    if (error !== undefined && (isError || typeof obj.kind === "string" || Array.isArray(obj.completedCalls) || Array.isArray(obj.suggestions) || obj.failedCall !== undefined)) {
      let text = `${typeof obj.kind === "string" && obj.kind ? `[${obj.kind}] ` : ""}${error}${formatLocationSuffix(obj.location)}`;
      const suggestions = collectSuggestions(obj.suggestions);
      if (suggestions.length > 0) text += `\nSuggestions: ${capTextBudget(scrubSecrets(suggestions.join(", ")), 4_096)}`;
      const callLines: string[] = [], abortedLines: string[] = [];
      if (Array.isArray(obj.completedCalls)) {
        for (const entry of obj.completedCalls) {
          const call = parseJsonRecord(entry);
          if (!call) continue;
          const tool = truthyString(call.tool) ?? "tool", status = truthyString(call.status) ?? "completed";
          const duration = typeof call.durationMs === "number" && Number.isFinite(call.durationMs) ? call.durationMs : undefined;
          const callError = truthyString(call.error), aborted = status === "aborted" || status === "running";
          (aborted ? abortedLines : callLines).push(formatCallLine(tool, aborted ? "aborted" : status, duration, callError));
        }
      }
      const failedCall = parseJsonRecord(obj.failedCall), failedError = truthyString(failedCall?.error);
      const failedInput = failedCall ? scrubSecrets(JSON.stringify(failedCall.input ?? {}) ?? "{}") : "";
      const failedLine = failedCall ? scrubSecrets(`Failed call: ${truthyString(failedCall.tool) ?? "tool"}(${failedInput.slice(0, 200)})${failedError ? ` -> ${failedError}` : ""}`).slice(0, 360) : "";
      if (failedLine) text += `\n\n${failedLine}`;
      if (callLines.length > 0) text += `\n\nCompleted calls:\n${callLines.join("\n")}`;
      if (abortedLines.length > 0) text += `\n\nAborted calls:\n${abortedLines.join("\n")}`;
      for (const section of [formatCodeModeWarnings(obj.warnings), formatCodeModeLogs(obj.logs, obj.logsTruncated === true)]) {
        if (section) text += `\n\n${section}`;
      }
      return scrubAndTruncateToolOutput(text);
    }
    if ("result" in obj && Object.keys(obj).every((k) => k === "result" || k === "logs" || k === "logsTruncated" || k === "warnings")) {
      const logsText = formatCodeModeLogs(obj.logs, obj.logsTruncated === true), warningsText = formatCodeModeWarnings(obj.warnings);
      const body = typeof obj.result === "string" ? obj.result : obj.result === null || obj.result === undefined ? (logsText || warningsText ? "" : "null") : capTextBudget(scrubSecrets(JSON.stringify(obj.result) ?? "null"), TOOL_OUTPUT_MAX_CHARS);
      return scrubAndTruncateToolOutput([body, warningsText, logsText].filter((section) => section.length > 0).join("\n\n"));
    }
  }
  return scrubAndTruncateToolOutput(typeof raw === "string" ? raw : (JSON.stringify(raw) ?? "{}"));
}

const readBlockText = (b: any): string | undefined => b?.type === "text" && typeof b.text === "string" ? b.text : b?.content?.type === "text" && typeof b.content.text === "string" ? b.content.text : undefined;
const exitCodeOfRecord = (rec: Record<string, unknown> | undefined): number | undefined => {
  const c = rec?.exitCode ?? rec?.exit_code;
  return typeof c === "number" && Number.isFinite(c) ? c : undefined;
};
const exitCodeOf = (v: unknown) => exitCodeOfRecord(parseJsonRecord(v));

interface ExtractedToolResult {
  readonly output: unknown;
  readonly exitCode?: number;
  readonly parsedRawOutput?: boolean;
  readonly parsedContent?: boolean;
}

export function extractToolExitCode(update: AcpSessionUpdate, unwrapped?: unknown, preParsed?: ExtractedToolResult): number | undefined {
  if (preParsed?.exitCode !== undefined) return preParsed.exitCode;
  const direct = preParsed?.parsedRawOutput ? undefined : exitCodeOf(update.rawOutput);
  if (direct !== undefined) return direct;
  if (!preParsed?.parsedContent) {
    for (const b of Array.isArray(update.content) ? (update.content as any[]) : []) {
      const txt = readBlockText(b), c = txt !== undefined ? exitCodeOf(txt) : undefined;
      if (c !== undefined) return c;
    }
  }
  const m = typeof unwrapped === "string" ? /\[exit code:\s*(-?\d+)\]\s*$/.exec(unwrapped.slice(-64)) : null;
  return m?.[1] !== undefined && Number.isFinite(Number(m[1])) ? Number(m[1]) : undefined;
}

function unwrapStructuredToolOutput(value: unknown): { readonly value: unknown; readonly exitCode?: number } {
  const obj = parseJsonRecord(value);
  if (!obj) return { value };
  const exitCode = exitCodeOfRecord(obj);
  const suf = exitCode !== undefined && exitCode !== 0 ? `\n[exit code: ${exitCode}]` : "";
  if (typeof obj.output === "string") return { value: `${obj.output.trimEnd()}${suf}`, exitCode };
  if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
    return { value: `${[obj.stdout, obj.stderr].filter((s): s is string => typeof s === "string" && s.trimEnd().length > 0).map((s) => s.trimEnd()).join("\n")}${suf}`, exitCode };
  }
  return { value, exitCode };
}

const EDIT_DIFF_MAX_CHARS = 64 * 1024;
const EDIT_DIFF_TRUNC_SUFFIX = "\n... [truncated]";
const EDIT_DIFF_PRECAP_CHARS = EDIT_DIFF_MAX_CHARS + SCRUB_BOUNDARY_MARGIN_CHARS;

function assembleDiffBlock(b: any, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  const file = b.path ? String(b.path) : "(file)";
  const header = `--- ${file}\n+++ ${file}`;
  if (header.length > maxChars) return { text: header.slice(0, safeHeadEnd(header, maxChars)), truncated: true };
  const parts = [header];
  let remaining = maxChars - header.length;
  let truncated = false;
  for (const [raw, prefix] of [[b.oldText, "-"], [b.newText, "+"]] as const) {
    if (typeof raw !== "string") continue;
    if (remaining <= 1) { truncated = true; break; }
    remaining -= 1;
    const res = formatCappedDiffLines(raw, prefix, remaining);
    if (res.text) { parts.push(res.text); remaining -= res.text.length; }
    if (res.truncated) { truncated = true; break; }
  }
  return { text: parts.join("\n"), truncated };
}

function formatDiffBlock(b: any): string {
  const res = assembleDiffBlock(b, EDIT_DIFF_PRECAP_CHARS);
  return res.truncated ? appendTruncSuffix(res.text, EDIT_DIFF_PRECAP_CHARS, EDIT_DIFF_TRUNC_SUFFIX, true) : res.text;
}

function formatCappedDiffLines(raw: string, prefix: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0) return { text: "", truncated: true };
  const lines: string[] = [], prefixAndSpace = `${prefix} `;
  let outLen = 0, pos = 0, truncated = false;
  const push = (part: string, sep: number) => { lines.push(part); outLen += sep + part.length; };
  while (pos <= raw.length) {
    const sep = lines.length > 0 ? 1 : 0, avail = maxChars - outLen - sep;
    if (avail <= 0) { truncated = true; break; }
    if (avail < prefixAndSpace.length) { push(prefixAndSpace.slice(0, avail), sep); truncated = true; break; }
    const lineBudget = avail - prefixAndSpace.length;
    const nl = raw.indexOf("\n", pos), rawLineEnd = nl === -1 ? raw.length : nl;
    const lineEnd = nl !== -1 && rawLineEnd > pos && raw.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    if (lineEnd - pos > lineBudget) {
      push(prefixAndSpace + raw.slice(pos, Math.max(pos, safeHeadEnd(raw, pos + lineBudget))), sep);
      truncated = true;
      break;
    }
    push(prefixAndSpace + raw.slice(pos, lineEnd), sep);
    if (nl === -1) break;
    pos = nl + 1;
  }
  return { text: lines.join("\n"), truncated };
}

/** Extracts ACP-only edit permission metadata from a permission tool call without reading files from disk. */
export function extractEditPermissionMetadata(toolCall: AcpPermissionRequestParams["toolCall"]): { filepath?: string; diff?: string } {
  const content = Array.isArray(toolCall?.content) ? toolCall.content : [];
  const diffPath = (b: any): string => typeof b?.path === "string" && b.path.trim() ? b.path.trim() : typeof b?.filepath === "string" && b.filepath.trim() ? b.filepath.trim() : "";
  const locationPath = (Array.isArray(toolCall?.locations) ? toolCall.locations : []).map((l) => typeof l?.path === "string" ? l.path.trim() : "").find((p) => p) ?? "";
  const filepath = scrubSecrets(locationPath || (content.map((b: any) => b && typeof b === "object" && b.type === "diff" ? diffPath(b) : "").find((p) => p) ?? "")).trim();
  const blocks: string[] = [];
  let assembledLen = 0, wasTruncated = false;
  for (const b of content as any[]) {
    if (!b || typeof b !== "object" || b.type !== "diff") continue;
    const candidate = diffPath(b) || filepath;
    if (candidate && isSensitiveResource(candidate)) continue;
    const sepLen = blocks.length > 0 ? 2 : 0;
    if (assembledLen + sepLen >= EDIT_DIFF_PRECAP_CHARS) { wasTruncated = true; break; }
    const res = assembleDiffBlock(b, EDIT_DIFF_PRECAP_CHARS - assembledLen - sepLen);
    blocks.push(res.text);
    assembledLen += sepLen + res.text.length;
    if (res.truncated) { wasTruncated = true; break; }
  }
  const diff = appendTruncSuffix(blocks.length > 0 ? scrubSecrets(blocks.join("\n\n")) : "", EDIT_DIFF_MAX_CHARS, EDIT_DIFF_TRUNC_SUFFIX, wasTruncated);
  return { ...(filepath ? { filepath } : {}), ...(diff ? { diff } : {}) };
}

export function extractToolResult(update: AcpSessionUpdate, options?: { readonly includeRawOutput?: boolean; readonly parseStructured?: boolean }): ExtractedToolResult {
  if (options?.includeRawOutput !== false && update.rawOutput !== undefined && update.rawOutput !== null) {
    if (options?.parseStructured === false) return { output: update.rawOutput };
    const res = unwrapStructuredToolOutput(update.rawOutput);
    return { output: res.value, exitCode: res.exitCode, parsedRawOutput: true };
  }
  if (Array.isArray(update.content) && update.content.length > 0) {
    const parseStructured = options?.parseStructured !== false, items = update.content as any[];
    let exitCode: number | undefined, parsedContent = false;
    const parts = items.map((b) => {
      const raw = readBlockText(b), isText = raw !== undefined;
      const text = isText ? raw : b?.type === "diff" ? formatDiffBlock(b) : JSON.stringify(b);
      if (!parseStructured) return text;
      if (isText) parsedContent = true;
      const res = unwrapStructuredToolOutput(text);
      if (isText && exitCode === undefined && res.exitCode !== undefined) exitCode = res.exitCode;
      return items.length === 1 ? res.value : (typeof res.value === "string" ? res.value : JSON.stringify(res.value));
    });
    return { output: items.length === 1 ? parts[0] : parts.join("\n"), ...(exitCode !== undefined ? { exitCode } : {}), ...(parsedContent ? { parsedContent } : {}) };
  }
  return { output: { status: update.status ?? "completed", title: update.title } };
}

export const extractToolContentText = (update: AcpSessionUpdate, options?: { readonly includeRawOutput?: boolean; readonly parseStructured?: boolean }): unknown =>
  extractToolResult(update, options).output;
