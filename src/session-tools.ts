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
  if (!trimmed) return (typeof kind === "string" && KIND_DISPLAY_NAMES[kind.trim().toLowerCase()]) || "tool";
  const lower = trimmed.toLowerCase();
  if (isCodeModeToolName(trimmed)) return "execute";
  if (BUILTIN_DISPLAY_NAMES[lower]) return BUILTIN_DISPLAY_NAMES[lower];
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
    if (title) steps.push({ title, status: (typeof rec.status === "string" && STEP_ALIASES[rec.status.trim().toLowerCase()]) || "pending" });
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
  return calls.length > 0 ? calls.join(" + ") : undefined;
}

export function deriveToolTitle(update: AcpSessionUpdate, fallbackName: string, isCodeMode = false, codeModeSummary?: string | null): string {
  const raw = update.rawInput ?? update.args, rawObj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const rawTitle = typeof update.title === "string" ? update.title.trim() : "";
  if (fallbackName === "plan handoff" && (!rawTitle || /^(?:run\s+)?exit_plan_mode$/i.test(rawTitle))) return "Hand off plan to execution";

  if (!rawTitle || GENERIC_CALL_MCP_TITLE_RE.test(rawTitle) || rawTitle.toLowerCase() === fallbackName.toLowerCase()) {
    if (MCP_STATIC_TITLES[fallbackName]) return MCP_STATIC_TITLES[fallbackName];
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
  for (const [target, sources] of (displayName && INPUT_MOVES[displayName]) ?? DEFAULT_INPUT_MOVES) {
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
  for (const k of (displayName && INPUT_DELETES[displayName]) ?? []) delete out[k];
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

export function joinHeadTailWithCap(head: string, tail: string, extraOmitted = 0): string {
  let omitted = Math.max(0, extraOmitted + head.length + tail.length - TOOL_OUTPUT_MAX_CHARS);
  let marker = formatTruncationMarker(omitted);
  for (let i = 0; i < 6; i++) {
    const budget = Math.max(0, TOOL_OUTPUT_MAX_CHARS - marker.length);
    let headLen = Math.min(head.length, Math.floor(budget / 2));
    const tailLen = Math.min(tail.length, budget - headLen);
    if (headLen + tailLen < budget) headLen = Math.min(head.length, budget - tailLen);
    const headEnd = safeHeadEnd(head, headLen);
    const tailStart = safeTailStart(tail, tail.length - tailLen);
    const nextOmitted = extraOmitted + (head.length - headEnd) + tailStart;
    const nextMarker = formatTruncationMarker(nextOmitted);
    if (
      nextOmitted === omitted &&
      nextMarker.length === marker.length &&
      headEnd + nextMarker.length + (tail.length - tailStart) <= TOOL_OUTPUT_MAX_CHARS
    ) {
      return `${head.slice(0, headEnd)}${nextMarker}${tail.slice(tailStart)}`;
    }
    omitted = nextOmitted;
    marker = nextMarker;
  }
  const budget = Math.max(0, TOOL_OUTPUT_MAX_CHARS - marker.length);
  const headEnd = safeHeadEnd(head, Math.min(head.length, Math.floor(budget / 2)));
  const tailStart = safeTailStart(tail, tail.length - Math.min(tail.length, budget - headEnd));
  const finalMarker = formatTruncationMarker(extraOmitted + (head.length - headEnd) + tailStart);
  const out = `${head.slice(0, headEnd)}${finalMarker}${tail.slice(tailStart)}`;
  if (out.length <= TOOL_OUTPUT_MAX_CHARS) return out;
  const trimmedHeadEnd = safeHeadEnd(head, Math.max(0, headEnd - (out.length - TOOL_OUTPUT_MAX_CHARS)));
  return `${head.slice(0, trimmedHeadEnd)}${formatTruncationMarker(extraOmitted + (head.length - trimmedHeadEnd) + tailStart)}${tail.slice(tailStart)}`.slice(0, TOOL_OUTPUT_MAX_CHARS);
}

export function truncateToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_MAX_CHARS) return text;
  let omitted = text.length - TOOL_OUTPUT_MAX_CHARS;
  let marker = formatTruncationMarker(omitted);
  for (let i = 0; i < 6; i++) {
    const budget = Math.max(0, TOOL_OUTPUT_MAX_CHARS - marker.length);
    const headEnd = safeHeadEnd(text, Math.floor(budget / 2));
    const tailStart = safeTailStart(text, text.length - (budget - headEnd));
    const nextOmitted = Math.max(0, tailStart - headEnd);
    const nextMarker = formatTruncationMarker(nextOmitted);
    if (
      nextOmitted === omitted &&
      nextMarker.length === marker.length &&
      headEnd + nextMarker.length + (text.length - tailStart) <= TOOL_OUTPUT_MAX_CHARS
    ) {
      return `${text.slice(0, headEnd)}${nextMarker}${text.slice(tailStart)}`;
    }
    omitted = nextOmitted;
    marker = nextMarker;
  }
  const budget = Math.max(0, TOOL_OUTPUT_MAX_CHARS - marker.length);
  const headEnd = safeHeadEnd(text, Math.floor(budget / 2));
  const tailStart = safeTailStart(text, text.length - (budget - headEnd));
  const finalMarker = formatTruncationMarker(Math.max(0, tailStart - headEnd));
  const out = `${text.slice(0, headEnd)}${finalMarker}${text.slice(tailStart)}`;
  if (out.length <= TOOL_OUTPUT_MAX_CHARS) return out;
  const trimmedHeadEnd = safeHeadEnd(text, Math.max(0, headEnd - (out.length - TOOL_OUTPUT_MAX_CHARS)));
  return `${text.slice(0, trimmedHeadEnd)}${formatTruncationMarker(Math.max(0, tailStart - trimmedHeadEnd))}${text.slice(tailStart)}`;
}

export function scrubAndTruncateToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_MAX_CHARS) return scrubSecrets(text);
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

function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, mapStrings(v, fn)]));
  return value;
}

/** Scrubs secrets across a structured value while bounding oversized strings via head+tail pre-capping. */
export const scrubUnknownValueBounded = (value: unknown): unknown => mapStrings(value, scrubAndTruncateToolOutput);

function preCapStringForScrub(value: string, cap: number): string {
  const limit = cap + SCRUB_BOUNDARY_MARGIN_CHARS;
  if (value.length <= limit) return value;
  return `${value.slice(0, safeHeadEnd(value, limit))}...[truncated]`;
}

export function serializeCappedToolInput(normalized: unknown, options?: { readonly scrub?: boolean; readonly maxChars?: number }): string {
  const max = Math.max(0, Math.trunc(options?.maxChars ?? DEFAULT_TOOL_INPUT_MAX_CHARS));
  const shouldScrub = options?.scrub ?? true;
  const prep = shouldScrub
    ? mapStrings(normalized ?? {}, (s) => scrubSecrets(preCapStringForScrub(s, max)))
    : (normalized ?? {});
  const raw = JSON.stringify(prep) ?? "{}";
  if (raw.length <= max) return raw;
  let current = prep, prevCap = Number.POSITIVE_INFINITY;
  for (const cap of [Math.max(256, Math.floor(max * 0.75)), 2_048, 1_024, 512, 256, 128]) {
    if (cap >= prevCap) continue;
    current = mapStrings(current, (s) => (s.length > cap ? `${s.slice(0, safeHeadEnd(s, Math.max(0, cap - 14)))}...[truncated]` : s));
    prevCap = cap;
    const json = JSON.stringify(current) ?? "{}";
    if (json.length <= max) return json;
  }
  let pLen = Math.max(0, Math.min(raw.length, max - 32)), out = JSON.stringify({ truncated: true, preview: raw.slice(0, pLen) });
  while (out.length > max && pLen > 0) out = JSON.stringify({ truncated: true, preview: raw.slice(0, (pLen = Math.max(0, pLen - Math.max(1, out.length - max)))) });
  if (out.length <= max) return out;
  const marker = JSON.stringify({ truncated: true });
  return marker.length <= max ? marker : max >= 2 ? "{}" : "";
}

function parseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    const t = value.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) return undefined;
    try { const p = JSON.parse(t); return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : undefined; } catch { return undefined; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function formatCodeModeWarnings(rawWarnings: unknown): string {
  if (!Array.isArray(rawWarnings)) return "";
  const lines = rawWarnings.slice(0, 20).flatMap((entry) => {
    if (typeof entry === "string") {
      const text = entry.trim();
      return text ? [`- ${text.slice(0, 1_000)}`] : [];
    }
    const record = parseJsonRecord(entry);
    if (!record) return [];
    const kind = typeof record.kind === "string" && record.kind.trim() ? record.kind.trim() : "";
    const message = typeof record.message === "string" ? record.message.trim() : "";
    if (!kind && !message) return [];
    const loc = parseJsonRecord(record.location);
    const location = loc && typeof loc.line === "number" && Number.isFinite(loc.line) && typeof loc.column === "number" && Number.isFinite(loc.column) ? ` (line ${loc.line}, col ${loc.column})` : "";
    const suggestions = Array.isArray(record.suggestions) ? record.suggestions.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
    const suggestionText = suggestions.length > 0 ? ` Suggestions: ${suggestions.join(", ")}` : "";
    return [`- ${kind ? `[${kind}] ` : ""}${message.slice(0, 1_000)}${location}${suggestionText}`.trim()];
  });
  return lines.length > 0 ? `Warnings:\n${lines.join("\n")}` : "";
}

export function formatCodeModeToolOutput(raw: unknown, isError = false): string {
  const obj = parseJsonRecord(raw);
  if (obj) {
    const error = typeof obj.error === "string" ? obj.error : undefined;
    if (error !== undefined && (isError || typeof obj.kind === "string" || Array.isArray(obj.completedCalls) || Array.isArray(obj.suggestions) || obj.failedCall !== undefined)) {
      const kind = typeof obj.kind === "string" && obj.kind ? `[${obj.kind}] ` : "";
      let text = `${kind}${error}`;
      const loc = parseJsonRecord(obj.location);
      if (loc && typeof loc.line === "number" && Number.isFinite(loc.line) && typeof loc.column === "number" && Number.isFinite(loc.column)) text += ` (line ${loc.line}, col ${loc.column})`;
      const suggestions = Array.isArray(obj.suggestions) ? obj.suggestions.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
      if (suggestions.length > 0) text += `\nSuggestions: ${suggestions.join(", ")}`;
      const callLines: string[] = [];
      const abortedLines: string[] = [];
      if (Array.isArray(obj.completedCalls)) {
        for (const entry of obj.completedCalls) {
          const call = parseJsonRecord(entry);
          if (!call) continue;
          const tool = typeof call.tool === "string" && call.tool ? call.tool : "tool";
          const rawStatus = typeof call.status === "string" && call.status ? call.status : "completed";
          const duration = typeof call.durationMs === "number" && Number.isFinite(call.durationMs) ? call.durationMs : undefined;
          const callError = typeof call.error === "string" && call.error ? call.error : undefined;
          if (rawStatus === "aborted" || rawStatus === "running") {
            abortedLines.push(`- ${tool} (aborted${duration !== undefined ? `, ${duration}ms` : ""}${callError ? `: ${callError}` : ""})`);
          } else {
            callLines.push(`- ${tool} (${rawStatus}${duration !== undefined ? `, ${duration}ms` : ""}${callError ? `: ${callError}` : ""})`);
          }
        }
      }
      const failedCall = parseJsonRecord(obj.failedCall);
      let failedLine = "";
      if (failedCall) {
        const failedTool = typeof failedCall.tool === "string" && failedCall.tool ? failedCall.tool : "tool";
        const compactInput = (JSON.stringify(failedCall.input ?? {}) ?? "{}").slice(0, 200);
        const callError = typeof failedCall.error === "string" && failedCall.error ? failedCall.error : undefined;
        failedLine = `Failed call: ${failedTool}(${compactInput})${callError ? ` -> ${callError}` : ""}`.slice(0, 360);
      }
      if (failedLine) text += `\n\n${failedLine}`;
      if (callLines.length > 0) text += `\n\nCompleted calls:\n${callLines.join("\n")}`;
      if (abortedLines.length > 0) text += `\n\nAborted calls:\n${abortedLines.join("\n")}`;
      const warningsText = formatCodeModeWarnings(obj.warnings);
      if (warningsText) text += `\n\n${warningsText}`;
      const logs = Array.isArray(obj.logs) ? obj.logs.filter((s): s is string => typeof s === "string") : [];
      if (logs.length > 0) text += `\n\nLogs:\n${logs.join("\n")}${obj.logsTruncated === true ? "\n...[logs truncated]" : ""}`;
      return scrubAndTruncateToolOutput(text);
    }
    if ("result" in obj && Object.keys(obj).every((k) => k === "result" || k === "logs" || k === "logsTruncated" || k === "warnings")) {
      const logs = Array.isArray(obj.logs) ? obj.logs.filter((s): s is string => typeof s === "string") : [];
      const logsText = logs.length > 0 ? `Logs:\n${logs.join("\n")}${obj.logsTruncated === true ? "\n...[logs truncated]" : ""}` : "";
      const warningsText = formatCodeModeWarnings(obj.warnings);
      let body: string;
      if (typeof obj.result === "string") body = obj.result;
      else if (obj.result === null || obj.result === undefined) body = logsText || warningsText ? "" : "null";
      else body = JSON.stringify(obj.result) ?? "null";
      const text = [body, warningsText, logsText].filter((section) => section.length > 0).join("\n\n");
      return scrubAndTruncateToolOutput(text);
    }
  }
  return scrubAndTruncateToolOutput(typeof raw === "string" ? raw : (JSON.stringify(raw) ?? "{}"));
}

const readBlockText = (b: any): string | undefined => b?.type === "text" && typeof b.text === "string" ? b.text : b?.content?.type === "text" && typeof b.content.text === "string" ? b.content.text : undefined;
const exitCodeOf = (v: unknown) => {
  const rec = parseJsonRecord(v);
  const c = rec?.exitCode ?? rec?.exit_code;
  return typeof c === "number" && Number.isFinite(c) ? c : undefined;
};

export function extractToolExitCode(update: AcpSessionUpdate, unwrapped?: unknown): number | undefined {
  const direct = exitCodeOf(update.rawOutput);
  if (direct !== undefined) return direct;
  for (const b of Array.isArray(update.content) ? (update.content as any[]) : []) {
    const txt = readBlockText(b), c = txt !== undefined ? exitCodeOf(txt) : undefined;
    if (c !== undefined) return c;
  }
  const m = typeof unwrapped === "string" ? /\[exit code:\s*(-?\d+)\]\s*$/.exec(unwrapped.trimEnd()) : null;
  return m?.[1] !== undefined && Number.isFinite(Number(m[1])) ? Number(m[1]) : undefined;
}

function unwrapStructuredToolOutput(value: unknown): unknown {
  const obj = parseJsonRecord(value);
  if (!obj) return value;
  const code = obj.exit_code ?? obj.exitCode, suf = typeof code === "number" && Number.isFinite(code) && code !== 0 ? `\n[exit code: ${code}]` : "";
  if (typeof obj.output === "string") return `${obj.output.trimEnd()}${suf}`;
  if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
    return `${[obj.stdout, obj.stderr].filter((s): s is string => typeof s === "string" && s.trimEnd().length > 0).map((s) => s.trimEnd()).join("\n")}${suf}`;
  }
  return value;
}

const EDIT_DIFF_MAX_CHARS = 64 * 1024;
const EDIT_DIFF_TRUNC_SUFFIX = "\n... [truncated]";
const EDIT_DIFF_PRECAP_CHARS = EDIT_DIFF_MAX_CHARS + SCRUB_BOUNDARY_MARGIN_CHARS;

function formatDiffBlock(b: any): string {
  const file = b.path ? String(b.path) : "(file)";
  const header = `--- ${file}\n+++ ${file}`;
  if (header.length > EDIT_DIFF_PRECAP_CHARS) {
    const maxBody = EDIT_DIFF_PRECAP_CHARS - EDIT_DIFF_TRUNC_SUFFIX.length;
    return `${header.slice(0, safeHeadEnd(header, maxBody))}${EDIT_DIFF_TRUNC_SUFFIX}`;
  }
  const parts = [header];
  let remaining = EDIT_DIFF_PRECAP_CHARS - header.length;
  let truncated = false;
  for (const [raw, prefix] of [[b.oldText, "-"], [b.newText, "+"]] as const) {
    if (typeof raw !== "string") continue;
    if (remaining <= 1) {
      truncated = true;
      break;
    }
    remaining -= 1;
    const res = formatCappedDiffLines(raw, prefix, remaining);
    if (res.text) {
      parts.push(res.text);
      remaining -= res.text.length;
    }
    if (res.truncated) {
      truncated = true;
      break;
    }
  }
  const rawBody = parts.join("\n");
  if (!truncated) return rawBody;
  const maxBody = EDIT_DIFF_PRECAP_CHARS - EDIT_DIFF_TRUNC_SUFFIX.length;
  const body = rawBody.length > maxBody ? rawBody.slice(0, safeHeadEnd(rawBody, maxBody)) : rawBody;
  return `${body}${EDIT_DIFF_TRUNC_SUFFIX}`;
}

function formatCappedDiffLines(raw: string, prefix: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0) return { text: "", truncated: true };
  const lines: string[] = [];
  const prefixAndSpace = `${prefix} `;
  let outLen = 0;
  let pos = 0;
  let truncated = false;
  while (pos <= raw.length) {
    const needSep = lines.length > 0;
    const avail = maxChars - outLen - (needSep ? 1 : 0);
    if (avail <= 0) {
      truncated = true;
      break;
    }
    if (avail < prefixAndSpace.length) {
      const part = prefixAndSpace.slice(0, avail);
      lines.push(part);
      outLen += (needSep ? 1 : 0) + part.length;
      truncated = true;
      break;
    }
    const lineBudget = avail - prefixAndSpace.length;
    const scanLimit = Math.min(raw.length, pos + lineBudget + 2);
    let nl = -1;
    for (let i = pos; i < scanLimit; i++) {
      if (raw.charCodeAt(i) === 10) {
        nl = i;
        break;
      }
    }
    const rawLineEnd = nl === -1 ? raw.length : nl;
    const hasCr = nl !== -1 && rawLineEnd > pos && raw.charCodeAt(rawLineEnd - 1) === 13;
    const lineEnd = hasCr ? rawLineEnd - 1 : rawLineEnd;
    if (lineEnd - pos > lineBudget) {
      const sliceEnd = Math.max(pos, safeHeadEnd(raw, pos + lineBudget));
      const part = prefixAndSpace + raw.slice(pos, sliceEnd);
      lines.push(part);
      outLen += (needSep ? 1 : 0) + part.length;
      truncated = true;
      break;
    }
    const part = prefixAndSpace + raw.slice(pos, lineEnd);
    lines.push(part);
    outLen += (needSep ? 1 : 0) + part.length;
    if (nl === -1) break;
    pos = nl + 1;
  }
  return { text: lines.join("\n"), truncated };
}

/** Extracts ACP-only edit permission metadata from a permission tool call without reading files from disk. */
export function extractEditPermissionMetadata(toolCall: AcpPermissionRequestParams["toolCall"]): { filepath?: string; diff?: string } {
  const content = Array.isArray(toolCall?.content) ? toolCall.content : [];
  const diffPath = (b: any): string => typeof b?.path === "string" && b.path.trim() ? b.path.trim() : typeof b?.filepath === "string" && b.filepath.trim() ? b.filepath.trim() : "";
  const locationPath = (Array.isArray(toolCall?.locations) ? toolCall.locations : [])
    .map((l) => typeof l?.path === "string" ? l.path.trim() : "")
    .find((p) => p) ?? "";
  const fallbackPath = content
    .filter((b: any) => b && typeof b === "object" && b.type === "diff")
    .map((b: any) => diffPath(b))
    .find((p) => p) ?? "";
  const filepath = scrubSecrets(locationPath || fallbackPath).trim();
  const blocks: string[] = [];
  let assembledLen = 0;
  let wasTruncated = false;
  for (const b of content as any[]) {
    if (!b || typeof b !== "object" || b.type !== "diff") continue;
    const candidate = diffPath(b) || filepath;
    if (candidate && isSensitiveResource(candidate)) continue;
    const sepLen = blocks.length > 0 ? 2 : 0;
    if (assembledLen + sepLen >= EDIT_DIFF_PRECAP_CHARS) {
      wasTruncated = true;
      break;
    }
    let remaining = EDIT_DIFF_PRECAP_CHARS - assembledLen - sepLen;
    const file = b.path ? String(b.path) : "(file)";
    const header = `--- ${file}\n+++ ${file}`;
    if (header.length > remaining) {
      const part = header.slice(0, safeHeadEnd(header, remaining));
      blocks.push(part);
      assembledLen += sepLen + part.length;
      wasTruncated = true;
      break;
    }
    const parts = [header];
    remaining -= header.length;
    for (const [raw, prefix] of [[b.oldText, "-"], [b.newText, "+"]] as const) {
      if (typeof raw !== "string") continue;
      if (remaining <= 1) {
        wasTruncated = true;
        remaining = 0;
        break;
      }
      remaining -= 1;
      const res = formatCappedDiffLines(raw, prefix, remaining);
      if (res.text) {
        parts.push(res.text);
        remaining -= res.text.length;
      }
      if (res.truncated) {
        wasTruncated = true;
        remaining = 0;
        break;
      }
    }
    const block = parts.join("\n");
    blocks.push(block);
    assembledLen += sepLen + block.length;
    if (wasTruncated) break;
  }
  let diff = blocks.length > 0 ? scrubSecrets(blocks.join("\n\n")) : "";
  if (diff.length > EDIT_DIFF_MAX_CHARS || wasTruncated) {
    const maxBody = EDIT_DIFF_MAX_CHARS - EDIT_DIFF_TRUNC_SUFFIX.length;
    const body = diff.length > maxBody ? diff.slice(0, safeHeadEnd(diff, maxBody)) : diff;
    diff = `${body}${EDIT_DIFF_TRUNC_SUFFIX}`;
  }
  return { ...(filepath ? { filepath } : {}), ...(diff ? { diff } : {}) };
}

export function extractToolContentText(update: AcpSessionUpdate, options?: { readonly includeRawOutput?: boolean; readonly parseStructured?: boolean }): unknown {
  if (options?.includeRawOutput !== false && update.rawOutput !== undefined && update.rawOutput !== null) return unwrapStructuredToolOutput(update.rawOutput);
  if (Array.isArray(update.content)) {
    const parseStructured = options?.parseStructured !== false;
    const texts = (update.content as any[]).map((b) => {
      const txt = readBlockText(b);
      if (txt !== undefined) return txt;
      if (b?.type === "diff") return formatDiffBlock(b);
      return JSON.stringify(b);
    });
    if (texts.length === 1) return parseStructured ? unwrapStructuredToolOutput(texts[0]) : texts[0];
    if (texts.length > 1) return texts.map((t) => { const u = parseStructured ? unwrapStructuredToolOutput(t) : t; return typeof u === "string" ? u : JSON.stringify(u); }).join("\n");
  }
  return { status: update.status ?? "completed", title: update.title };
}
