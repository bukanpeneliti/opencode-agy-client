import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Plugin } from "@opencode/plugin";
import type { AcpHttpMcpServer } from "./code-mode-config.js";
import {
  LoopbackMcpHttpServer, RpcError, assertCapabilityActive, canonicalizePath, canonicalizePathAsync, dispatchMcpRpc,
  isPlainRecord, mcpObjectSchema, mcpTextResult, nonEmpty, normalizePathKey, readToolArguments, setBoundedMapEntry,
  type McpSessionCapability,
} from "./mcp-http.js";
import { ACP_PROVIDER_ID, isLocalStatusMessage, isOrchestratorModel, parseBackgroundResultTags } from "./prompt-guard.js";
import { ANSI_ESCAPE_RE, CONTROL_CHAR_RE, SENSITIVE_GLOB_NAMES, isPathInsideRoot, isSensitiveExternalPath, isSensitiveRelativePath, isSensitiveResource, matchesSensitiveGlobToken, scrubSecrets } from "./security.mjs";

const SUBAGENT_SERVER_NAME = "opencode-subagent";
const SUBAGENT_TOOL_NAME = "run";
const SUBAGENT_CANCEL_TOOL_NAME = "cancel";
// OpenCode's native action, so the parent's own `subagent` rules and saved approvals apply per target agent.
const SUBAGENT_PERMISSION_ACTION = "subagent";
const LEGACY_SUBAGENT_PERMISSION_ACTION = "opencode_agy_client.subagent";

interface SubagentModel { readonly providerID: string; readonly id: string; readonly variant?: string; }
interface ChatModelInfo { readonly providerID: string; readonly id: string; readonly variants: readonly string[]; }
export interface SubagentCapability extends McpSessionCapability { readonly parentSessionID: string; readonly parentAgent: string; readonly cwd: string; readonly activeTurnModelID?: string; }
type Capability = SubagentCapability;
interface SessionInfo {
  readonly id: string; readonly parentID?: string; readonly agent?: string;
  readonly model?: SubagentModel & { readonly modelID?: string };
  readonly location?: { readonly directory: string }; readonly metadata?: Record<string, unknown>;
  readonly permissions?: ReadonlyArray<any>; readonly outcome?: "succeeded" | "failed" | "interrupted";
  readonly error?: unknown; readonly time?: { readonly archived?: number; readonly updated?: number; readonly idle?: number; readonly busy?: number; readonly created?: number };
}
type SubagentContext = Pick<Plugin.Context, "session" | "permission" | "tool" | "agent" | "model"> & {
  readonly storage?: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; remove(key: string): Promise<void> };
};
interface AgentPermissionRule { readonly action?: string; readonly resource?: string; readonly effect?: string; }
interface PrimaryAgentPolicy { readonly permissions: ReadonlyArray<AgentPermissionRule>; readonly hasExplicitSubagentPolicy: boolean; }
interface AgentCatalogData {
  readonly subagents: ReadonlyMap<string, SubagentTarget>;
  readonly primaryAgents: ReadonlyMap<string, PrimaryAgentPolicy>;
  readonly chatModels: readonly ChatModelInfo[] | undefined;
  readonly failed?: boolean;
  readonly filteredByParent: Map<string, ReadonlyMap<string, SubagentTarget>>;
}
interface SubagentTarget { readonly id: string; readonly model?: SubagentModel; readonly readOnly: boolean; readonly description: string; }
interface ResolvedSubagentTarget extends SubagentTarget { readonly model: SubagentModel; readonly verifiedChild?: SessionInfo; }
interface BackgroundJobEntry { readonly kind: string; readonly label: string; readonly shellID?: string; }
interface SubagentRun {
  readonly runID: string; readonly parentSessionID: string; readonly parentAgent: string; readonly parentCwd: string;
  readonly description: string; readonly agent: string; readonly model: SubagentModel; readonly readOnly: boolean;
  readonly promptHash?: string;
  readonly autoAllowedByParentAgent: boolean; readonly continueSessionID?: string; readonly controller: AbortController;
  readonly backgroundJobs: Map<string, BackgroundJobEntry>;
  readonly activeJobs: Map<string, BackgroundJobEntry>;
  readonly persistentShellIds: Set<string>;
  awaitingBackground: boolean; restoredAwaitingBackground?: boolean; askedUserForApproval?: boolean; idleHasBackground?: boolean; wakeBackgroundWait?: () => void; wokenByJobEnd?: boolean;
  readonly persistedSavedAt?: number;
  lastAssistantCount?: number; childSessionID?: string; promptDispatched?: boolean; detached: boolean; succeeded: boolean; childSettled: boolean;
  abortCode?: string; abortMessage?: string; preserveUnsettled?: boolean; guardUnsettled?: boolean; settlePromise?: Promise<void>; completionPromise?: Promise<void>;
  resumedFrom?: "reload" | "restart"; resumedAnnounced?: boolean;
}
type ChildGuardRun = Readonly<Pick<SubagentRun, "parentCwd" | "readOnly" | "childSessionID">> & { readonly model: { readonly providerID: string } };
type UnsettledChildGuard = ChildGuardRun & { readonly runID: string; readonly parentSessionID: string; readonly retainedAt: number };
type ValidatedSubagentInput =
  | { readonly action: "run"; readonly description: string; readonly prompt: string; readonly agent?: string; readonly model?: SubagentModel; readonly sessionID?: string }
  | { readonly action: "cancel"; readonly sessionID: string };

class SubagentFailure extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "SubagentFailure"; }
}

const MAX_REQUEST_BYTES = 256 * 1024, MAX_PROMPT_BYTES = 128 * 1024, SUBAGENT_MAX_OUTPUT_BYTES = 32_768, MAX_ERROR_CHARS = 2_000;
const CHILD_INTERRUPT_MS = 2_000, CHILD_SETTLE_MS = 5_000, SETTLED_NOTICE_TTL_MS = 5 * 60_000, COMPLETED_RUN_TTL_MS = 10 * 60_000;
// Evicting a guard lifts the restrictions on a child that may still be running, so this outlasts the other TTLs; it only bounds leaks from missed session.deleted events.
const UNSETTLED_GUARD_TTL_MS = 60 * 60_000;
const INTERRUPTED_SUBAGENT_RUNS_STORAGE_KEY = "opencode-agy-client:interrupted-subagents";
const RELOAD_CANCELLED_CHILDREN_STORAGE_KEY = "opencodeAgyClientReloadCancelledSubagents";
const RELOAD_RESUME_TTL_MS = 60_000, SHUTDOWN_RESUME_TTL_MS = 10 * 60_000, MAX_TRACKED_RECORDS = 100, CATALOG_CACHE_TTL_MS = 30_000;
const BACKGROUND_RECONCILE_INTERVAL_MS = 5_000, BACKGROUND_RECONCILE_MAX_INTERVAL_MS = 60_000, BACKGROUND_RECONCILE_DEADLINE_MS = 10 * 60_000;
const RECENT_UNDELIVERED_RESULT_WINDOW_MS = 60_000;
const AGENT_ID_PATTERN = /^[A-Za-z0-9._-]+$/, SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const ACP_BRAIN_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const SUBAGENT_INPUT_ALLOWED_KEYS = new Set(["action", "description", "prompt", "agent", "model", "sessionID"]);

const READ_SEARCH_ACTIONS = new Set(["read", "glob", "grep", "list", "search", "find"]);
const EDIT_ACTIONS = new Set([
  "edit", "write", "patch", "delete", "move", "apply_patch", "multiedit",
  "edit_file", "write_file", "replace_file_content", "write_to_file", "multi_replace_file_content",
]);
const BLOCKED_SUBAGENT_NAMES = new Set([
  "task", "subagent", "subagent_run", "subagent_status", "subagent_cancel", "delegate",
  "opencode-subagent", "opencode_subagent", "opencode_agy_client.subagent",
  "mcp_opencode-subagent_run", "mcp_opencode-subagent_status", "mcp_opencode-subagent_cancel",
  "opencode-delegate", "opencode_delegate", "opencode-worktree", "opencode_worktree", "opencode_agy_client.delegate",
  "mcp_opencode-delegate_run", "mcp_opencode-delegate_status", "mcp_opencode-delegate_cancel",
  "opencode_api", "handoff",
]);
const BLOCKED_SUBAGENT_NAMESPACES = new Set(["opencode-subagent", "opencode_subagent", "opencode-delegate", "opencode_delegate", "opencode-agy-client", "agy-client", "subagent", "opencode-worktree", "opencode_worktree", "opencode.session", "opencode_session", "opencode-session"]);
const BLOCKED_PREFIXES = [
  "mcp_opencode-subagent_", "mcp_opencode_subagent_", "opencode-subagent_", "opencode_subagent_",
  "mcp_opencode-delegate_", "mcp_opencode_delegate_", "opencode-delegate_", "opencode_delegate_",
  "mcp_opencode-worktree_", "mcp_opencode_worktree_", "opencode-worktree_", "opencode_worktree_",
  "opencode_agy_client.",
  "opencode-subagent:", "opencode-subagent/", "opencode_subagent:", "opencode_subagent/",
  "opencode-delegate:", "opencode-delegate/", "opencode_delegate:", "opencode_delegate/",
  "opencode-worktree:", "opencode-worktree/", "opencode_worktree:", "opencode_worktree/",
  "opencode.session.", "antigravity.",
  "opencode_session_", "mcp_opencode_session_", "opencode-session_", "mcp_opencode-session_",
  "opencode_session:", "opencode_session/", "opencode-session:", "opencode-session/",
];
const BLOCKED_HASH_SUFFIX_RE = /^((?:mcp_)?(?:opencode[-_]subagent|opencode[-_]delegate|opencode[-_]worktree))_[0-9a-f]{8}(?=$|[_:/])/i;
const BLOCKED_AGY_CHILD_ANTIGRAVITY_ACTIONS = new Set([
  "antigravity.opencode_worktree",
  "antigravity.opencode_session_move",
  "antigravity.invoke_subagent",
  "antigravity.define_subagent",
  "antigravity.manage_subagents",
  "antigravity.swarm",
  "antigravity.subagent",
  "antigravity.run_workflow",
]);
const AGY_EXECUTABLE_BASENAME_RE = /^agy(?:\.(?:exe|cmd|bat|ps1))?$/i;
const SHELL_ENV_ASSIGNMENT_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPER_KEYWORDS = new Set([
  "env", "command", "exec", "nohup", "nice", "time", "timeout", "sudo", "start-process", "eval", "iex", "invoke-expression",
  "if", "then", "do", "else", "elif", "!", "{", "xargs", "find", "start", "call",
]);
const XARGS_VALUE_OPTIONS = new Set([
  "-I", "-L", "-P", "-E", "-n", "-s", "-d", "-a",
  "--replace", "--max-args", "--max-lines", "--max-procs", "--max-chars", "--delimiter", "--eof", "--arg-file", "--process-slot-var",
]);
const SHELL_WRAPPER_OPTION_TOKEN_RE = /^(?:--|-{1,2}[A-Za-z0-9].*)$/;
const SHELL_WRAPPER_VALUE_OPTIONS = new Set([
  "-u", "--user", "-g", "--group", "-n", "-s", "--signal", "-k", "--kill-after", "-c", "--close-from", "-p", "--prompt", "-r", "--role", "-t", "--type", "-U", "--other-user",
  "-workingdirectory", "-windowstyle", "-verb", "-credential", "-redirectstandardoutput", "-redirectstandarderror", "-redirectstandardinput", "-environment", "-argumentlist", "-args",
]);
const SHELL_WRAPPER_NUMBER_RE = /^\d+(?:\.\d+)?[smhd]?$/;
const SHELL_WRAPPER_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const POWERSHELL_VALUE_OPTIONS = new Set(["-executionpolicy", "-ep", "-workingdirectory", "-windowstyle", "-inputformat", "-outputformat", "-configurationname", "-settingsfile"]);
const SEARCH_EXECUTABLES = new Set(["rg", "grep", "egrep", "fgrep", "findstr", "select-string"]);
const PATTERN_OPTION_NAMES = new Set(["--match", "--regexp", "--pattern", "-pattern"]);
const SEARCH_SHORT_VALUE_FLAGS = new Set(["-g", "-t", "-T", "-A", "-B", "-C", "-m", "-f", "-d"]);
const SEARCH_LONG_VALUE_FLAGS = new Set(["--glob", "--iglob", "--type", "--type-not", "--max-count", "--include", "--exclude", "--exclude-dir", "--directories", "--file", "-path", "-literalpath"]);
const SEARCH_SHORT_ARG_FLAG_CHARS = new Set(["e", ...[...SEARCH_SHORT_VALUE_FLAGS].map((flag) => flag.slice(1))]);
const MAX_SHELL_RECURSION_DEPTH = 4;
const ANSI_C_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
};
const SENSITIVE_GLOB_PROBES = SENSITIVE_GLOB_NAMES.flatMap((name) => [name, `${name}.local`]);

export function isBlockedSubagentName(name: string, namespace?: string): boolean {
  const ns = (namespace ?? "").trim().toLowerCase().replace(BLOCKED_HASH_SUFFIX_RE, "$1");
  const lower = name.trim().toLowerCase().replace(BLOCKED_HASH_SUFFIX_RE, "$1");
  return (ns !== "" && BLOCKED_SUBAGENT_NAMESPACES.has(ns)) || BLOCKED_SUBAGENT_NAMES.has(lower) || BLOCKED_PREFIXES.some((p) => lower.startsWith(p));
}

interface LatestAssistantScan {
  readonly assistant: any | undefined;
  readonly assistantCount: number;
}

function scanLatestAssistant(messages: readonly any[], priorAssistantCount: number): LatestAssistantScan {
  let assistantCount = 0;
  let latest: any | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.type === "assistant" && !isLocalStatusMessage(message)) {
      assistantCount += 1;
      latest ??= message;
    }
  }
  return { assistant: assistantCount > priorAssistantCount ? latest : undefined, assistantCount };
}

function sessionContextStamp(info: SessionInfo): string {
  const updated = [info.time?.updated, info.time?.idle, info.time?.created].find((v): v is number => typeof v === "number" && Number.isFinite(v));
  return `${info.outcome ?? ""}\0${updated ?? ""}`;
}

interface ShellWord {
  readonly raw: string;
  readonly value: string;
  readonly quoted: boolean;
  readonly substitutions: readonly string[];
}

interface MutableShellWord {
  raw: string;
  value: string;
  quoted: boolean;
  substitutions: string[];
}

interface ShellSegment {
  readonly words: readonly ShellWord[];
}

function readCommandSubstitutionParen(text: string, openParenIndex: number): { readonly inner: string; readonly endIndex: number } | undefined {
  let depth = 0;
  let quote: "'" | '"' | "`" | undefined;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (quote === '"' || quote === "`") {
      if (ch === "\\") { i += 1; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "(") { depth += 1; continue; }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { inner: text.slice(openParenIndex + 1, i), endIndex: i + 1 };
    }
  }
  return undefined;
}

function readCommandSubstitutionBacktick(text: string, startIndex: number): { readonly inner: string; readonly endIndex: number } | undefined {
  for (let i = startIndex + 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\") { i += 1; continue; }
    if (ch === "`") return { inner: text.slice(startIndex + 1, i), endIndex: i + 1 };
  }
  return undefined;
}

const joinShellWords = (tokens: readonly ShellWord[]): string => tokens.length === 1 ? tokens[0]!.value : tokens.map((token) => token.raw).join(" ");
const joinRemaining = (tokens: readonly ShellWord[]): string | undefined => tokens.length === 0 ? undefined : joinShellWords(tokens);
const finiteNumber = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function shellLineContinuationLength(command: string, index: number): number {
  const ch = command[index];
  if (ch !== "\\" && ch !== "`") return 0;
  const next = command[index + 1];
  if (next === "\n") return 2;
  if (next === "\r" && command[index + 2] === "\n") return 3;
  return 0;
}

function parseShell(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let words: ShellWord[] = [];
  let current: MutableShellWord | undefined;
  const ensureCurrent = (): MutableShellWord => (current ??= { raw: "", value: "", quoted: false, substitutions: [] });
  const flushWord = () => { if (current) { words.push(current); current = undefined; } };
  const flushSegment = () => {
    flushWord();
    if (words.length > 0) { segments.push({ words }); words = []; }
  };
  const appendSubstitution = (word: MutableShellWord, index: number): number | undefined => {
    const sub = command[index] === "$" && command[index + 1] === "("
      ? readCommandSubstitutionParen(command, index + 1)
      : command[index] === "`" ? readCommandSubstitutionBacktick(command, index) : undefined;
    if (!sub) return undefined;
    const slice = command.slice(index, sub.endIndex);
    word.raw += slice; word.value += slice;
    word.substitutions.push(sub.inner);
    return sub.endIndex;
  };
  const length = command.length;
  let i = 0;
  while (i < length) {
    const ch = command[i]!;
    if (ch === "\\" || ch === "`") {
      const continuation = shellLineContinuationLength(command, i);
      if (continuation > 0) { i += continuation; continue; }
    }
    if (ch === "$" && command[i + 1] === '"') { ensureCurrent().raw += "$"; i += 1; continue; }
    if (ch === "'" || (ch === "$" && command[i + 1] === "'")) {
      const ansiC = ch === "$", word = ensureCurrent();
      word.quoted = true;
      word.raw += ansiC ? "$'" : "'";
      i += ansiC ? 2 : 1;
      while (i < length && command[i] !== "'") {
        const c = command[i]!, next = command[i + 1];
        if (!ansiC || c !== "\\" || next === undefined) { word.raw += c; word.value += c; i += 1; continue; }
        const hexMax = next === "x" ? 2 : next === "u" ? 4 : next === "U" ? 8 : 0;
        let end = i + 2;
        if (hexMax > 0) {
          while (end < length && end - (i + 2) < hexMax && /[0-9a-fA-F]/.test(command[end]!)) end += 1;
          if (end > i + 2) {
            const code = Number.parseInt(command.slice(i + 2, end), 16);
            word.raw += command.slice(i, end);
            word.value += String.fromCodePoint(code <= 0x10ffff ? code : 0xfffd);
            i = end;
            continue;
          }
        } else if (next >= "0" && next <= "7") {
          while (end < length && end - (i + 1) < 3 && command[end]! >= "0" && command[end]! <= "7") end += 1;
          word.raw += command.slice(i, end);
          word.value += String.fromCharCode(Number.parseInt(command.slice(i + 1, end), 8) & 0xff);
          i = end;
          continue;
        }
        word.raw += c + next;
        word.value += ANSI_C_ESCAPES[next] ?? (c + next);
        i += 2;
      }
      if (i < length) { word.raw += command[i]!; i += 1; }
      continue;
    }
    if (ch === '"') {
      const word = ensureCurrent();
      word.quoted = true; word.raw += ch; i += 1;
      while (i < length && command[i] !== '"') {
        const c = command[i]!;
        if (c === "\\" || c === "`") {
          const continuation = shellLineContinuationLength(command, i);
          if (continuation > 0) { i += continuation; continue; }
        }
        if (c === "\\") {
          const nextCh = command[i + 1];
          if (nextCh === '"' || nextCh === "\\") { word.raw += c + nextCh; word.value += nextCh; i += 2; continue; }
          word.raw += c; word.value += c; i += 1; continue;
        }
        if (c === "$" || c === "`") {
          const next = appendSubstitution(word, i);
          if (next !== undefined) { i = next; continue; }
        }
        word.raw += c; word.value += c; i += 1;
      }
      if (i < length) { word.raw += command[i]!; i += 1; }
      continue;
    }
    if (ch === "$" || ch === "`") {
      const next = appendSubstitution(ensureCurrent(), i);
      if (next !== undefined) { i = next; continue; }
    }
    if (ch === " " || ch === "\t" || ch === "\r") { flushWord(); i += 1; continue; }
    if (ch === "\n" || ch === ";" || ch === "(" || ch === ")") { flushSegment(); i += 1; continue; }
    if (ch === "&" || ch === "|") { flushSegment(); i += command[i + 1] === ch ? 2 : 1; continue; }
    if (ch === "<" || ch === ">") { flushWord(); i += 1; continue; }
    const word = ensureCurrent();
    word.raw += ch; word.value += ch; i += 1;
  }
  flushSegment();
  return segments;
}

function executableBasename(value: string): string {
  const trimmed = value.trim();
  const sep = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return trimmed.slice(sep + 1).toLowerCase();
}

function isAgyExecutableToken(value: string): boolean {
  const trimmed = value.trim();
  if (AGY_EXECUTABLE_BASENAME_RE.test(executableBasename(trimmed))) return true;
  if (AGY_EXECUTABLE_BASENAME_RE.test(executableBasename(trimmed.replace(/[\^`]/g, "")))) return true;
  if (!/^[A-Za-z]:\\/.test(trimmed)) {
    const slashParts = trimmed.split("/");
    const slashLast = slashParts[slashParts.length - 1] ?? "";
    if (AGY_EXECUTABLE_BASENAME_RE.test(slashLast.replace(/\\(.)/g, "$1").toLowerCase())) return true;
  }
  return false;
}

interface ShellWrapperScan {
  readonly index: number;
  readonly startProcessAgy: boolean;
  readonly nestedCommands: readonly string[];
}

function splitOptionTokenValue(value: string): { readonly flag: string; readonly inline?: string } {
  if (!value.startsWith("-")) return { flag: value };
  const colon = value.indexOf(":"), eq = value.indexOf("=");
  const sep = colon > 0 && eq > 0 ? Math.min(colon, eq) : colon > 0 ? colon : eq;
  return sep > 0 ? { flag: value.slice(0, sep), inline: value.slice(sep + 1) } : { flag: value };
}

function matchPowerShellEncodedOption(value: string): { readonly inline?: string } | undefined {
  const { flag, inline } = splitOptionTokenValue(value);
  const lower = flag.toLowerCase();
  const matches = lower === "-encodedcommand" || lower === "-ec" || (lower.length >= 3 && "-encodedcommand".startsWith(lower));
  return matches ? (inline !== undefined ? { inline } : {}) : undefined;
}

function decodePowerShellEncodedCommand(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return undefined;
  const unpadded = cleaned.replace(/=+$/, "");
  if (unpadded.length === 0 || unpadded.length % 4 === 1) return undefined;
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.length === 0 || bytes.length % 2 !== 0) return undefined;
  const decoded = bytes.toString("utf16le").replace(/^\uFEFF/, "").replace(/\0+$/g, "");
  return decoded.trim() ? decoded : undefined;
}

function powershellNestedCommands(after: readonly ShellWord[]): string[] {
  for (let i = 0; i < after.length; i += 1) {
    const raw = after[i]!.value, value = raw.toLowerCase();
    if (value === "-file") return [];
    if (!value.startsWith("-")) continue;
    const encoded = matchPowerShellEncodedOption(raw);
    if (encoded) {
      const payload = encoded.inline ?? after[++i]?.value;
      const decoded = payload ? decodePowerShellEncodedCommand(payload) : undefined;
      if (decoded) return [decoded];
      continue;
    }
    if (value === "-c" || (value.length >= 2 && "-command".startsWith(value))) {
      const command = joinRemaining(after.slice(i + 1));
      return command ? [command] : [];
    }
    if (POWERSHELL_VALUE_OPTIONS.has(value)) i += 1;
  }
  return [];
}

function extractPowerShellArgumentCommands(payload: string): string[] {
  const out: string[] = [];
  for (const segment of parseShell(payload)) {
    if (segment.words.length > 0) out.push(...powershellNestedCommands(segment.words));
  }
  return out;
}

function startProcessArgumentCommands(words: readonly ShellWord[], startIndex: number): string[] {
  const nested: string[] = [];
  for (let i = startIndex; i < words.length; i += 1) {
    const { flag, inline } = splitOptionTokenValue(words[i]!.value);
    const lowerFlag = flag.toLowerCase();
    if (lowerFlag !== "-args" && !(lowerFlag.length >= 4 && "-argumentlist".startsWith(lowerFlag))) continue;
    const payload = inline !== undefined ? inline : words[i + 1]?.value;
    if (inline === undefined && words[i + 1] !== undefined) i += 1;
    if (!payload) continue;
    nested.push(...extractPowerShellArgumentCommands(payload));
  }
  return nested;
}

function scanShellWrappers(words: readonly ShellWord[]): ShellWrapperScan {
  let i = 0;
  let startProcessAgy = false;
  const nestedCommands: string[] = [];
  while (i < words.length) {
    const word = words[i]!;
    if (!word.quoted && (word.value === "&" || SHELL_ENV_ASSIGNMENT_TOKEN_RE.test(word.value))) { i += 1; continue; }
    const wrapper = word.value.toLowerCase();
    if (!SHELL_WRAPPER_KEYWORDS.has(wrapper)) return { index: i, startProcessAgy, nestedCommands };
    i += 1;
    if (wrapper === "start-process") nestedCommands.push(...startProcessArgumentCommands(words, i));
    if (wrapper === "find") {
      let foundExec = false;
      while (i < words.length) {
        const token = words[i]!.value.toLowerCase();
        if (token === "-exec" || token === "-execdir" || token === "-ok" || token === "-okdir") { i += 1; foundExec = true; break; }
        i += 1;
      }
      if (foundExec) continue;
      return { index: i, startProcessAgy, nestedCommands };
    }
    if (wrapper === "start" && i < words.length && words[i]!.value === "") i += 1;
    if (wrapper === "eval" || wrapper === "iex" || wrapper === "invoke-expression") {
      const rest = words.slice(i);
      while (rest.length > 0 && (wrapper === "eval" ? rest[0]!.value === "--" : /^-(?:c|command)$/i.test(rest[0]!.value))) rest.shift();
      const nested = joinShellWords(rest);
      if (nested.trim()) nestedCommands.push(nested);
      return { index: words.length, startProcessAgy, nestedCommands };
    }
    while (i < words.length) {
      const option = words[i]!;
      const value = option.value;
      if (SHELL_WRAPPER_OPTION_TOKEN_RE.test(value)) {
        const lower = value.toLowerCase();
        const envAttachedSplit = wrapper === "env" ? /^-S(.+)$/.exec(value)?.[1] : undefined;
        if (wrapper === "env" && (value === "-S" || lower === "--split-string" || lower.startsWith("--split-string=") || envAttachedSplit !== undefined)) {
          const inlineSplit = lower.startsWith("--split-string=") ? value.slice("--split-string=".length) : envAttachedSplit;
          const next = words[i + 1];
          const split = inlineSplit ?? next?.value;
          if (split) nestedCommands.push(split);
          i += inlineSplit !== undefined || next === undefined ? 1 : 2;
          continue;
        }
        if (wrapper === "start-process") {
          const filePath = /^-filepath[:=](.+)$/i.exec(value);
          if (filePath && isAgyExecutableToken(filePath[1]!.replace(/^["']|["']$/g, ""))) startProcessAgy = true;
        }
        if (wrapper === "xargs" && (XARGS_VALUE_OPTIONS.has(value) || XARGS_VALUE_OPTIONS.has(lower))) { i += 2; continue; }
        i += SHELL_WRAPPER_VALUE_OPTIONS.has(lower) ? 2 : 1;
        continue;
      }
      if (SHELL_WRAPPER_NUMBER_RE.test(value) || (!option.quoted && SHELL_ENV_ASSIGNMENT_TOKEN_RE.test(value))) { i += 1; continue; }
      break;
    }
  }
  return { index: i, startProcessAgy, nestedCommands };
}

function nestedShellCommandStrings(words: readonly ShellWord[], execIndex: number): string[] {
  const base = executableBasename(words[execIndex]?.value ?? "");
  const after = words.slice(execIndex + 1);
  const joinRaw = (first: string, rest: readonly ShellWord[]): string | undefined => [first, ...rest.map((token) => token.raw)].join(" ").trim() || undefined;
  const asList = (command: string | undefined): string[] => command ? [command] : [];
  if (base === "cmd" || base === "cmd.exe") {
    const optionIndex = after.findIndex((word) => /^\/[ck]/i.test(word.value));
    if (optionIndex < 0) return [];
    const optionWord = after[optionIndex]!;
    return asList(optionWord.value.length > 2 ? joinRaw(optionWord.value.slice(2), after.slice(optionIndex + 1)) : joinRemaining(after.slice(optionIndex + 1)));
  }
  if (base === "pwsh" || base === "pwsh.exe" || base === "powershell" || base === "powershell.exe") {
    return powershellNestedCommands(after);
  }
  const shellBase = base.replace(/\.exe$/i, "");
  if (SHELL_WRAPPER_SHELLS.has(shellBase)) {
    for (let i = 0; i < after.length; i += 1) {
      const value = after[i]!.value;
      if (value.startsWith("--")) continue;
      const attached = /^-[A-Za-z]*?c(.+)$/i.exec(value);
      if (attached) return asList(joinRaw(attached[1]!, after.slice(i + 1)));
      if (/^-[A-Za-z]*c$/i.test(value)) return asList(joinRemaining(after.slice(i + 1)));
      if (value === "-o" || value === "+o" || value === "-O" || value === "+O") i += 1;
    }
    return [];
  }
  return [];
}

const SENSITIVE_GLOB_OPTIONS = { targets: SENSITIVE_GLOB_PROBES, skipDoubleStar: true, checkRelativePath: true };
const isSensitiveGlobToken = (token: string): boolean => matchesSensitiveGlobToken(token, SENSITIVE_GLOB_OPTIONS);
const GENERIC_SEARCH_GLOB_SEGMENT_RE = /^(?:\*+|\*+\.\*+)$/;
const isSensitiveSearchGlobToken = (token: string): boolean => {
  const normalized = token.replaceAll("\\", "/").split("/")
    .map((segment) => (GENERIC_SEARCH_GLOB_SEGMENT_RE.test(segment) ? "**" : segment))
    .join("/");
  return isSensitiveGlobToken(normalized);
};

const ALLOWED_STEP_OUTPUT_PLACEHOLDER = "__ALLOWED_STEP_OUTPUT__";
const RESUME_START_GRACE_MS = 15_000;
const RELOAD_INTERRUPT_ECHO_GRACE_MS = 10_000;

const QUOTED_SHELL_PATH_RE = /(['"])((?:(?!\1)[^\r\n;&|<>`])+)\1/g;
const UNQUOTED_SHELL_PATH_RE = /(?:file:\/\/[^\s"'`()[\]{},;<>|&]+|(?:[A-Za-z]:|~|[^\s"'`()[\]{},;<>|&=]*\.gemini)?(?:\\{1,2}|\/)[^\s"'`()[\]{},;<>|&]*)/g;

function redactAllowedStepOutputPaths(text: string, isAllowedPath: (candidate: string) => boolean): string {
  const check = (c: string): boolean => Boolean(c && !c.includes("$(") && (isAllowedPath(c) || (c.includes("\\\\") && isAllowedPath(c.replace(/\\\\/g, "\\")))));
  return text
    .replace(QUOTED_SHELL_PATH_RE, (full, quote: string, inner: string) => {
      const cand = inner.endsWith("\\") && !inner.endsWith("\\\\") && quote === '"' ? inner.slice(0, -1) : inner;
      return check(cand) ? `${quote}${ALLOWED_STEP_OUTPUT_PLACEHOLDER}${cand.length < inner.length ? "\\" : ""}${quote}` : full;
    })
    .replace(UNQUOTED_SHELL_PATH_RE, (match, offset: number, source: string) => {
      if (match === ALLOWED_STEP_OUTPUT_PLACEHOLDER) return match;
      const next = source[offset + match.length];
      const trimmed = match.endsWith("\\") && !match.endsWith("\\\\") && (next === '"' || next === "'") ? match.slice(0, -1) : match;
      return check(trimmed) ? (trimmed.length < match.length ? `${ALLOWED_STEP_OUTPUT_PLACEHOLDER}\\` : ALLOWED_STEP_OUTPUT_PLACEHOLDER) : match;
    });
}

function attachedShortSearchOption(value: string): { readonly flag: string; readonly value: string } | undefined {
  if (!/^-[A-Za-z]/.test(value)) return undefined;
  for (let i = 1; i < value.length; i += 1) {
    const flag = value[i]!;
    if (!/[A-Za-z]/.test(flag)) return undefined;
    if (!SEARCH_SHORT_ARG_FLAG_CHARS.has(flag)) continue;
    return i + 1 < value.length ? { flag, value: value.slice(i + 1) } : undefined;
  }
  return undefined;
}

function isSensitiveSearchOptionValue(rawValue: string, isAllowedPath?: (candidate: string) => boolean, alreadyRedacted = false): boolean {
  const value = rawValue.replace(/^["'`]+|["'`]+$/g, "");
  if (!value || isAllowedPath?.(value)) return false;
  const checked = isAllowedPath && !alreadyRedacted ? redactAllowedStepOutputPaths(value, isAllowedPath) : value;
  return Boolean(checked && (isSensitiveResource(checked) || isSensitiveGlobToken(checked)));
}

const isAllowedKeyValue = (key: string, val: string, isAllowedPath?: (candidate: string) => boolean): boolean =>
  Boolean(val && isAllowedPath?.(val) && !isSensitiveResource(key) && !isSensitiveGlobToken(key));

function isSensitiveShellToken(token: string, isAllowedPath?: (candidate: string) => boolean, alreadyRedacted = false): boolean {
  const cleaned = token.replace(/^["'`]+|["'`,;]+$/g, "");
  if (!cleaned) return false;
  const cands = cleaned.includes("\\") ? [cleaned, cleaned.replace(/\\(.)/g, "$1")] : [cleaned];
  if (cleaned.includes("^")) for (const cand of [...cands]) cands.push(cand.replace(/\^(.)?/g, "$1"));
  for (const cand of cands) {
    if (isAllowedPath?.(cand)) return false;
    const eq = cand.indexOf("=");
    if (eq > 0 && eq < cand.length - 1) {
      const key = cand.slice(0, eq), val = cand.slice(eq + 1).replace(/^["'`]+|["'`]+$/g, "");
      if (isAllowedKeyValue(key, val, isAllowedPath)) return false;
      const checkedVal = val && isAllowedPath && !alreadyRedacted ? redactAllowedStepOutputPaths(val, isAllowedPath) : val;
      if (checkedVal && (isSensitiveResource(checkedVal) || isSensitiveGlobToken(checkedVal))) return true;
    }
    const checkedCand = isAllowedPath && !alreadyRedacted ? redactAllowedStepOutputPaths(cand, isAllowedPath) : cand;
    if (isSensitiveResource(checkedCand) || isSensitiveGlobToken(checkedCand)) return true;
    const attached = attachedShortSearchOption(cand);
    if (attached && (attached.flag === "f" || attached.flag === "g") && isSensitiveSearchOptionValue(attached.value, isAllowedPath, alreadyRedacted)) return true;
    const colonOption = splitOptionAt(cand, ":");
    if (colonOption && isSearchValueFlag(colonOption.name) && isSensitiveSearchOptionValue(colonOption.value, isAllowedPath, alreadyRedacted)) return true;
  }
  return false;
}

function splitOptionAt(value: string, sep: ":" | "="): { readonly name: string; readonly lowerName: string; readonly value: string } | undefined {
  if (!value.startsWith("-")) return undefined;
  const idx = value.indexOf(sep);
  if (idx <= 1) return undefined;
  const name = value.slice(0, idx);
  return { name, lowerName: name.toLowerCase(), value: value.slice(idx + 1) };
}

function isPatternOptionToken(value: string): boolean {
  return value === "-e" || PATTERN_OPTION_NAMES.has(value.toLowerCase());
}

function isExplicitPatternFlag(value: string): boolean {
  if (value === "-e" || value === "-f") return true;
  const lower = value.toLowerCase();
  return PATTERN_OPTION_NAMES.has(lower) || lower === "--file";
}

function isSearchValueFlag(value: string): boolean {
  if (SEARCH_SHORT_VALUE_FLAGS.has(value)) return true;
  return SEARCH_LONG_VALUE_FLAGS.has(value.toLowerCase());
}

function searchScanStart(words: readonly ShellWord[], execIndex: number): number | undefined {
  const base = executableBasename(words[execIndex]?.value ?? "");
  const baseNoExe = base.replace(/\.exe$/i, "");
  if (SEARCH_EXECUTABLES.has(baseNoExe)) return execIndex + 1;
  if (base === "git" || base === "git.exe") {
    let i = execIndex + 1;
    while (i < words.length) {
      const value = words[i]!.value;
      if (value === "-c" || value === "-C" || value === "--git-dir" || value === "--work-tree") { i += 2; continue; }
      if (value.startsWith("-")) { i += 1; continue; }
      return value.toLowerCase() === "grep" ? i + 1 : undefined;
    }
  }
  return undefined;
}

function searchPatternExemptIndices(words: readonly ShellWord[], scanStart: number): Set<number> {
  const exempt = new Set<number>();
  let explicitPatternOptionSeen = false;
  let firstPositionalConsumed = false;
  let optionsEnded = false;
  let i = scanStart;
  while (i < words.length) {
    const value = words[i]!.value;
    if (!value) {
      if (!explicitPatternOptionSeen && !firstPositionalConsumed) firstPositionalConsumed = true;
      i += 1; continue;
    }
    if (!optionsEnded && value === "--") { optionsEnded = true; i += 1; continue; }
    if (!optionsEnded && value.startsWith("-") && value.length > 1) {
      const eqOption = splitOptionAt(value, "=");
      if (eqOption) {
        if (PATTERN_OPTION_NAMES.has(eqOption.lowerName) || eqOption.name === "-e") {
          exempt.add(i); explicitPatternOptionSeen = true;
        } else if (SEARCH_LONG_VALUE_FLAGS.has(eqOption.lowerName) || SEARCH_SHORT_VALUE_FLAGS.has(eqOption.name)) {
          if (eqOption.lowerName === "--file" || eqOption.name === "-f") explicitPatternOptionSeen = true;
        }
        i += 1; continue;
      }
      const colonOption = splitOptionAt(value, ":");
      if (colonOption && PATTERN_OPTION_NAMES.has(colonOption.lowerName)) {
        exempt.add(i); explicitPatternOptionSeen = true; i += 1; continue;
      }
      const attached = attachedShortSearchOption(value);
      if (attached && (attached.flag === "e" || attached.flag === "f")) {
        if (attached.flag === "e") exempt.add(i);
        explicitPatternOptionSeen = true; i += 1; continue;
      }
      if (isPatternOptionToken(value)) {
        if (i + 1 < words.length) exempt.add(i + 1);
        if (isExplicitPatternFlag(value)) explicitPatternOptionSeen = true;
        i += 2; continue;
      }
      if (isSearchValueFlag(value)) {
        if (isExplicitPatternFlag(value)) explicitPatternOptionSeen = true;
        i += 2; continue;
      }
      i += 1; continue;
    }
    if (!explicitPatternOptionSeen && !firstPositionalConsumed) {
      exempt.add(i); firstPositionalConsumed = true;
    }
    i += 1;
  }
  return exempt;
}

const AGY_RESOLVER_COMMANDS = new Set(["which", "where", "where.exe", "type", "get-command"]);

function isAgyResolverCommand(command: string): boolean {
  for (const segment of parseShell(command)) {
    const words = segment.words;
    if (words.length === 0) continue;
    let index = 0;
    while (index < words.length && !words[index]!.quoted && SHELL_ENV_ASSIGNMENT_TOKEN_RE.test(words[index]!.value)) index += 1;
    const base = executableBasename(words[index]?.value ?? "");
    const rest = words.slice(index + 1);
    if (base === "command" ? rest.some((word) => /^-[vV]$/.test(word.value)) : AGY_RESOLVER_COMMANDS.has(base)) {
      if (rest.some((word) => isAgyExecutableToken(word.value))) return true;
    }
  }
  return false;
}

function scanShellSegments(
  command: string,
  target: "agy" | "sensitive" | "either",
  isAllowedPath?: (candidate: string) => boolean,
  depth = 0,
): { readonly kind: "agy" | "sensitive" } | undefined {
  const checkAgy = target !== "sensitive";
  const checkSensitive = target !== "agy";
  for (const { words } of parseShell(command)) {
    if (depth < MAX_SHELL_RECURSION_DEPTH) {
      for (const word of words) for (const substitution of word.substitutions) {
        const hit = scanShellSegments(substitution, target, isAllowedPath, depth + 1);
        if (hit) return hit;
      }
    }
    const wrapperScan = scanShellWrappers(words);
    const execIndex = wrapperScan.index;
    if (checkAgy && (wrapperScan.startProcessAgy
      || (execIndex < words.length && (isAgyExecutableToken(words[execIndex]!.value) || words[execIndex]!.substitutions.some((sub) => isAgyResolverCommand(sub)))))) {
      return { kind: "agy" };
    }
    if (checkSensitive) {
      const scanStart = execIndex < words.length ? searchScanStart(words, execIndex) : undefined;
      const exempt = scanStart === undefined ? undefined : searchPatternExemptIndices(words, scanStart);
      for (let i = 0; i < words.length; i += 1) {
        if (exempt?.has(i)) continue;
        const value = words[i]!.value;
        if (!value || isAllowedPath?.(value)) continue;
        const effectiveValue = isAllowedPath ? redactAllowedStepOutputPaths(value, isAllowedPath) : value;
        if (isSensitiveShellToken(effectiveValue, isAllowedPath, true)) return { kind: "sensitive" };
        const eq = isAllowedPath ? effectiveValue.indexOf("=") : -1;
        if (eq > 0 && eq < effectiveValue.length - 1) {
          const key = effectiveValue.slice(0, eq), val = effectiveValue.slice(eq + 1).replace(/^["'`]+|["'`]+$/g, "");
          if (isAllowedKeyValue(key, val, isAllowedPath)) continue;
        }
        for (const fragment of effectiveValue.split(/[\s"'`()[\]{},;]+/)) {
          if (fragment && fragment !== effectiveValue && isSensitiveShellToken(fragment, isAllowedPath, true)) return { kind: "sensitive" };
        }
      }
    }
    if (depth < MAX_SHELL_RECURSION_DEPTH) {
      const nested = [...wrapperScan.nestedCommands, ...(execIndex < words.length ? nestedShellCommandStrings(words, execIndex) : [])];
      for (const nestedCommand of nested) {
        const hit = scanShellSegments(nestedCommand, target, isAllowedPath, depth + 1);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

function checkChildShellCommand(command: string, isAllowedStepOutput?: (candidate: string) => boolean): { readonly kind: "agy" | "sensitive" } | undefined {
  return scanShellSegments(String(command ?? ""), "either", isAllowedStepOutput, 0);
}

export function isAgyCommand(command: string): boolean {
  return scanShellSegments(String(command ?? ""), "agy", undefined, 0) !== undefined;
}

export function hasSensitiveShellToken(command: string, isAllowedPath?: (candidate: string) => boolean): boolean {
  return scanShellSegments(String(command ?? ""), "sensitive", isAllowedPath, 0) !== undefined;
}

const shouldDetachWithoutInterrupt = (r: SubagentRun, reason: "reload" | "shutdown"): boolean =>
  r.promptDispatched === true && (r.awaitingBackground || (reason === "reload" && r.model.providerID.toLowerCase() !== ACP_PROVIDER_ID));
function isChildSessionBusy(child: any): boolean {
  const busy = finiteNumber(child?.time?.busy), idle = finiteNumber(child?.time?.idle);
  return busy !== undefined && (idle === undefined || busy > idle);
}
function backgroundJobKey(kind: string, source: { readonly shellID?: unknown; readonly jobID?: unknown; readonly childSessionID?: unknown; readonly path?: unknown }, codemodeID = ""): string | undefined {
  if (kind === "shell") { const id = nonEmpty(source.shellID); return id ? `shell:${id}` : undefined; }
  if (kind === "codemode") { const id = nonEmpty(source.jobID) || codemodeID; return id ? `codemode:${id}` : undefined; }
  if (kind === "subagent") { const id = nonEmpty(source.childSessionID); return id ? `subagent:${id}` : undefined; }
  if (kind === "image" || kind === "video") { const p = nonEmpty(source.path); return p ? `${kind}:${p}` : undefined; }
  return undefined;
}
const isReadOnlySubagent = (readOnly: unknown, agent: string): boolean => readOnly === true || agent === "explore";
function normalizeRunDescription(description: string): string { return description.trim().replace(/\s+/g, " ").toLowerCase(); }
function hashSubagentPrompt(prompt: string): string { return crypto.createHash("sha256").update(prompt.trim()).digest("hex").slice(0, 24); }
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const formatModel = (m: SubagentModel) => `${m.providerID}/${m.id}${m.variant ? `#${m.variant}` : ""}`;
const agentDriftMessage = (expected: string, actual: string) => `OpenCode subagent child switched from "${expected}" to "${actual || "none"}"`;
const modelDriftMessage = (expected: SubagentModel, actual?: SubagentModel) =>
  `OpenCode subagent child switched from model "${formatModel(expected)}" to "${actual ? formatModel(actual) : "none"}". Start a fresh subagent session if you need a different model.`;
const SECRET_PATH_DENIAL_MESSAGE =
  "OpenCode subagent sessions cannot access credential or secret paths (.gemini, tokens, or secret files). Use the workspace or approved temp directory.";
const stripTerminalText = (text: string, maxChars = 1_000_000) =>
  text.slice(0, maxChars).replace(ANSI_ESCAPE_RE, "").replace(CONTROL_CHAR_RE, "").replace(/\r\n?/g, "\n");
const sanitizeText = (text: string, secrets: string[] = [], maxChars = MAX_ERROR_CHARS) =>
  scrubSecrets(stripTerminalText(text), secrets).trim().slice(0, maxChars);
const hasVisibleText = (text: string, maxChars = 1_000_000): boolean => stripTerminalText(text, maxChars).trim().length > 0;

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (isPlainRecord(error) && typeof error.message === "string") return error.message;
  try { return JSON.stringify(error); } catch { return String(error); }
}

const normVariant = (v?: string) => (!v || v.toLowerCase() === "default" ? undefined : v);
const isModelSame = (expected: SubagentModel, actual?: { readonly providerID: string; readonly id: string; readonly variant?: string }) =>
  Boolean(actual && actual.providerID === expected.providerID && actual.id === expected.id && normVariant(actual.variant) === normVariant(expected.variant));

const isAllowedSubagentModel = (m: SubagentModel): boolean =>
  !(m.providerID.toLowerCase() === ACP_PROVIDER_ID && isOrchestratorModel(m.id));

function parseSubagentModel(raw: string): SubagentModel {
  const t = raw.trim();
  if (!t || t.length > 160 || /\s/.test(t)) throw new TypeError('model must be a non-empty string in "provider/model" or "provider/model#variant" format without whitespace');
  const slash = t.indexOf("/");
  if (slash <= 0 || slash === t.length - 1) throw new TypeError('model must be in "provider/model" or "provider/model#variant" format');
  const providerID = t.slice(0, slash), rest = t.slice(slash + 1), hash = rest.indexOf("#");
  if (hash !== -1 && rest.indexOf("#", hash + 1) !== -1) throw new TypeError('model must contain at most one "#" variant separator');
  const id = hash === -1 ? rest : rest.slice(0, hash), rawVariant = hash === -1 ? undefined : rest.slice(hash + 1);
  if (!id || (hash !== -1 && !rawVariant)) throw new TypeError('model must be in "provider/model" or "provider/model#variant" format');
  if (!AGENT_ID_PATTERN.test(providerID) || !/^[A-Za-z0-9._:/-]+$/.test(id) || (rawVariant !== undefined && !AGENT_ID_PATTERN.test(rawVariant))) throw new TypeError("model contains invalid characters (allowed: letters, digits, '.', '_', '-', '/', ':', '#')");
  if (providerID.toLowerCase() === ACP_PROVIDER_ID && isOrchestratorModel(id)) throw new SubagentFailure("MODEL_INVALID", "Subagent model must not use an Antigravity Orchestrator model. Choose a standard chat model from tools.opencode.models.");
  const variant = rawVariant && rawVariant.toLowerCase() !== "default" ? rawVariant : undefined;
  return variant ? { providerID, id, variant } : { providerID, id };
}

const tryParseSubagentModel = (raw: unknown): SubagentModel | undefined => {
  if (typeof raw !== "string") return undefined;
  try { return parseSubagentModel(raw); } catch { return undefined; }
};

function parseModelObject(raw: unknown): SubagentModel | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const providerID = nonEmpty(raw.providerID), id = nonEmpty(raw.id) || nonEmpty(raw.modelID);
  if (!providerID || !id) return undefined;
  const rawVar = nonEmpty(raw.variant), variant = rawVar && rawVar.toLowerCase() !== "default" ? rawVar : undefined;
  return variant ? { providerID, id, variant } : { providerID, id };
}

function extractModelVariants(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((v) => (typeof v === "string" ? v.trim() : isPlainRecord(v) ? nonEmpty(v.id) || nonEmpty(v.name) : "")).filter(Boolean);
  if (isPlainRecord(raw)) return Object.keys(raw).filter(Boolean);
  return [];
}

function decodeResourcePath(resource: string): string | undefined {
  let value = resource.trim();
  if (!value || /^(?:https?|data|media):/i.test(value)) return undefined;
  if (/^file:\/\//i.test(value)) { try { value = decodeURIComponent(new URL(value).pathname); } catch { return undefined; } }
  if (process.platform === "win32" && /^\/[A-Za-z]:\//.test(value)) value = value.slice(1);
  return value;
}

function expandLocalResourcePath(cwd: string, value: string, homeDir: string): string {
  return value.startsWith("~")
    ? path.join(homeDir, value.slice(1).replace(/^[\\/]+/, ""))
    : path.isAbsolute(value) ? value : path.join(cwd, value);
}

function normalizeResourceTarget(cwd: string, resource: string, homeDir: string): { readonly direct: string } | { readonly candidate: string } | undefined {
  const value = decodeResourcePath(resource);
  if (value === undefined) return undefined;
  if (value === "*" || value === ".") return { direct: cwd };
  return { candidate: expandLocalResourcePath(cwd, value, homeDir) };
}

const MAX_RESOURCE_PATH_CACHE = 256;
const RESOURCE_PATH_CACHE_TTL_MS = 5_000;
const resourcePathCache = new Map<string, { readonly expiresAt: number; readonly value: string | undefined }>();
const workspaceCanonicalCache = new Map<string, { readonly expiresAt: number; readonly value: string }>();
async function canonicalizeWorkspaceDirCached(dir: string): Promise<string> {
  const key = normalizePathKey(dir), hit = workspaceCanonicalCache.get(key); if (hit && hit.expiresAt > Date.now()) return hit.value;
  const value = await canonicalizePathAsync(dir);
  setBoundedMapEntry(workspaceCanonicalCache, key, { expiresAt: Date.now() + RESOURCE_PATH_CACHE_TTL_MS, value }, MAX_RESOURCE_PATH_CACHE); return value;
}

export function clearResolveResourcePathCache(): void {
  resourcePathCache.clear();
}

export function resolveResourcePathCacheSize(): number {
  return resourcePathCache.size;
}

const resourcePathCacheKey = (cwd: string, resource: string, homeDir: string): string =>
  `${normalizePathKey(cwd)}\0${resource}\0${normalizePathKey(homeDir)}`;

function readResourcePathCache(cwd: string, resource: string, homeDir: string):
  | { readonly hit: true; readonly key: string; readonly value: string | undefined }
  | { readonly hit: false; readonly key: string; readonly target: ReturnType<typeof normalizeResourceTarget> } {
  const key = resourcePathCacheKey(cwd, resource, homeDir), cached = resourcePathCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return { hit: true, key, value: cached.value };
  if (cached) resourcePathCache.delete(key);
  return { hit: false, key, target: normalizeResourceTarget(cwd, resource, homeDir) };
}

function writeResourcePathCache(key: string, value: string | undefined, overwrite = true): string | undefined {
  if (overwrite || !resourcePathCache.has(key)) setBoundedMapEntry(resourcePathCache, key, { expiresAt: Date.now() + RESOURCE_PATH_CACHE_TTL_MS, value }, MAX_RESOURCE_PATH_CACHE);
  return value;
}

const resolveResourcePathCached = (cwd: string, resource: string, homeDir: string, resolve: (candidate: string) => string | Promise<string>, overwrite = true): string | undefined | Promise<string | undefined> => {
  const found = readResourcePathCache(cwd, resource, homeDir);
  if ("value" in found) return found.value;
  const { key, target } = found;
  const store = (resolved?: string) => writeResourcePathCache(key, !target ? undefined : "direct" in target ? target.direct : resolved, overwrite || !resourcePathCache.has(key));
  if (!target || "direct" in target) return store();
  const value = resolve(target.candidate);
  return typeof value === "string" ? store(value) : value.then(store);
};

export function resolveResourcePath(cwd: string, resource: string, homeDir = os.homedir()): string | undefined {
  return resolveResourcePathCached(cwd, resource, homeDir, canonicalizePath) as string | undefined;
}

export async function resolveResourcePathAsync(cwd: string, resource: string, homeDir = os.homedir()): Promise<string | undefined> {
  return (await resolveResourcePathCached(cwd, resource, homeDir, canonicalizePathAsync, false)) as string | undefined;
}

const MAX_STEP_ROOT_CACHE = 256;
const childStepRootsCache = new Map<string, readonly [string, string]>();

function getChildStepRoots(acpSessionId: string, homeDir: string): readonly [string, string] {
  const key = `${normalizePathKey(homeDir)}\0${acpSessionId}`;
  const cached = childStepRootsCache.get(key);
  if (cached) return cached;
  const roots: readonly [string, string] = [
    canonicalizePath(path.join(homeDir, ".gemini", "antigravity-cli", "brain", acpSessionId, ".system_generated", "steps")),
    canonicalizePath(path.join(homeDir, ".gemini", "antigravity", "brain", acpSessionId, ".system_generated", "steps")),
  ];
  setBoundedMapEntry(childStepRootsCache, key, roots, MAX_STEP_ROOT_CACHE);
  return roots;
}

function hasChildStepOutputPattern(cwd: string, resource: string, acpSessionId: string, homeDir: string): boolean {
  const raw = decodeResourcePath(resource);
  if (raw === undefined || /[\x00-\x1f\x7f*?[\]]/.test(raw)) return false;
  const withoutDrive = raw.replace(/^[A-Za-z]:(?=[\\/])/, "");
  if (withoutDrive.includes(":")) return false;
  if (raw.replaceAll("\\", "/").split("/").some((seg) => seg === "..")) return false;
  const lexicalNorm = path.resolve(expandLocalResourcePath(cwd, raw, homeDir)).replaceAll("\\", "/");
  const needle = `/${acpSessionId}/.system_generated/steps`;
  const checkStr = process.platform === "win32" ? lexicalNorm.toLowerCase() : lexicalNorm;
  const needleStr = process.platform === "win32" ? needle.toLowerCase() : needle;
  return checkStr.includes(needleStr);
}

function isResolvedChildStepOutputPath(resolved: string, acpSessionId: string, homeDir: string): boolean {
  const roots = getChildStepRoots(acpSessionId, homeDir);
  for (const root of roots) {
    if (isPathInsideRoot(root, resolved)) {
      const rel = path.relative(root, resolved);
      if (!isSensitiveRelativePath(rel, { blockGitDir: true, blockColonSegments: true })) return true;
    }
  }
  return false;
}

const canCheckChildStepOutput = (cwd: string, resource: string, acpSessionId: string | undefined, homeDir: string): acpSessionId is string =>
  Boolean(acpSessionId && ACP_BRAIN_ID_PATTERN.test(acpSessionId) && hasChildStepOutputPattern(cwd, resource, acpSessionId, homeDir));

const isResolvedStepOutput = (resolved: string | undefined, acpSessionId: string, homeDir: string): boolean =>
  Boolean(resolved && isResolvedChildStepOutputPath(resolved, acpSessionId, homeDir));

const isChildStepOutputCandidate = (candidate: string): boolean => candidate.toLowerCase().includes(".system_generated");

export function isChildStepOutputPath(cwd: string, resource: string, acpSessionId: string | undefined, homeDir = os.homedir()): boolean {
  return canCheckChildStepOutput(cwd, resource, acpSessionId, homeDir) && isResolvedStepOutput(resolveResourcePath(cwd, resource, homeDir), acpSessionId, homeDir);
}

async function isChildStepOutputPathAsync(cwd: string, resource: string, acpSessionId: string | undefined, homeDir = os.homedir()): Promise<boolean> {
  return canCheckChildStepOutput(cwd, resource, acpSessionId, homeDir) && isResolvedStepOutput(await resolveResourcePathAsync(cwd, resource, homeDir), acpSessionId, homeDir);
}

const MAX_PERMISSION_PATTERN_CACHE = 256;
const permissionPatternCache = new Map<string, RegExp>();

function compilePermissionPattern(pat: string): RegExp {
  const cached = permissionPatternCache.get(pat);
  if (cached) return cached;
  const compiled = new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  setBoundedMapEntry(permissionPatternCache, pat, compiled, MAX_PERMISSION_PATTERN_CACHE);
  return compiled;
}

function evaluateExplicitPermission(permissions: ReadonlyArray<AgentPermissionRule> | undefined, action: string, resource: string): "allow" | "deny" | "ask" | undefined {
  if (!Array.isArray(permissions)) return undefined;
  const target = action.trim().toLowerCase();
  let matched: "allow" | "deny" | "ask" | undefined;
  for (const p of permissions) {
    if (typeof p?.action !== "string" || p.action.trim().toLowerCase() !== target) continue;
    const pat = typeof p.resource === "string" ? p.resource : "";
    const ok = pat === "*" || compilePermissionPattern(pat).test(resource);
    if (ok && (p.effect === "allow" || p.effect === "deny" || p.effect === "ask")) matched = p.effect;
  }
  return matched;
}

/**
 * Current parent session rules for a child, in parent order because the last match wins.
 * Writable children skip parent `edit` and `subagent` denies so read-only planner agents can still delegate edits.
 */
function inheritedChildPermissions(parent: SessionInfo, readOnly: boolean): any[] {
  const rules = (Array.isArray(parent.permissions) ? parent.permissions : [])
    .filter((rule: unknown) => isPlainRecord(rule))
    .map((rule: any) => (typeof rule.effect === "string" ? { ...rule, effect: nonEmpty(rule.effect).toLowerCase() } : rule));
  return readOnly ? rules : rules.filter((rule: any) => !(rule.effect === "deny" && ["edit", "subagent"].includes(nonEmpty(rule.action).toLowerCase())));
}

function buildSubagentInstructions(subagents: readonly SubagentTarget[], options?: { readonly isCustomSubagentPolicy?: boolean }): string {
  const sorted = [...subagents].sort((a, b) => a.id.localeCompare(b.id));
  const summary = sorted.map((a) => `- ${a.id}${a.readOnly ? " [read-only]" : ""}${a.model ? "" : " [requires model]"}${a.description ? `: ${a.description}` : ""}`).join("\n");
  return (
    "Launch scoped tasks to OpenCode subagents. When the user addresses an OpenCode subagent with @<agent-name> (for example, @explore), invoke run with agent set to that name (without @) and a self-contained prompt. " +
    (options?.isCustomSubagentPolicy ? 'In this agent, this tool (opencode-subagent run) is the OpenCode "subagent" tool; use it for all OpenCode subagent runs. ' : "") +
    "Model resolution follows OpenCode v2 order: explicit model argument > agent's configured model > OpenCode default model (excluding Antigravity Orchestrator models). " +
    (sorted.some((a) => !a.model) ? 'Subagents marked [requires model] have no configured model and OpenCode has no eligible default model, so pass model as "provider/model" or "provider/model#variant" (excluding Antigravity Orchestrator models). ' : "") +
    (sorted.some((a) => a.id === "general") ? 'When the user requests a specific OpenCode model that is not a named subagent, call run with agent set to "general" (or "explore" for read-only work) and model set to "provider/model" or "provider/model#variant" (excluding Antigravity Orchestrator models). ' : "") +
    'To look up available OpenCode model IDs and variants, call tools.opencode.models({ type: "chat" }) inside the `code` MCP server\'s `execute` tool. ' +
    'Multiple independent calls can run concurrently. When launching parallel subagents, specify a concise structured output format in each prompt so returned summaries stay compact. Subagents always start asynchronously in the background immediately and notify this session via <background-result kind="subagent"> when idle; ' +
    "pass sessionID to continue a previous subagent session. DO NOT poll or duplicate a running subagent's work; end your response or work on non-overlapping tasks while waiting. " +
    "Use cancel with a child sessionID only when the user asks or to stop and redirect a running subagent before sending a new prompt. " +
    'A <background-result kind="subagent" state="running"> message is an interim update while background work (such as a shell command) is still running inside that child session; wait for state="completed" before reporting the subagent as finished, or call cancel with its sessionID if the interim result is already sufficient. ' +
    "Antigravity server-restart notices apply only to Antigravity native subagents and background tasks; OpenCode subagents run in OpenCode and auto-resume across plugin reloads and server restarts. Ignore earlier reload or restart interruption notices for active OpenCode subagents, wait for <background-result kind=\"subagent\">, and do not launch duplicate runs. " +
    `OpenCode subagent runs cannot access credential or secret paths, including .gemini (such as Antigravity brain/<id>/scratch); assign any temporary files to a task-specific directory under ${path.join(os.tmpdir(), "opencode")} or inside the workspace.\n\n` +
    `Available subagents (${sorted.map((a) => a.id).join(", ")}):\n${summary}`
  );
}

function buildSubagentTools(subagents: readonly SubagentTarget[]) {
  const agents = subagents.map((a) => a.id).sort((a, b) => a.localeCompare(b));
  const sessionIdProp = { type: "string", minLength: 1, maxLength: 128, description: "Child session ID." };
  return [
    {
      name: SUBAGENT_TOOL_NAME, title: "Subagent Run",
      description: 'Launch a scoped task to an OpenCode subagent (always starts in the background and notifies this session on completion) or continue via sessionID. Strip leading "@" from @<agent-name>.',
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        ...mcpObjectSchema({
          description: { type: "string", minLength: 1, maxLength: 200, description: "Short task label (<=200 chars)." },
          prompt: { type: "string", minLength: 1, maxLength: MAX_PROMPT_BYTES, description: `Self-contained prompt (<=${MAX_PROMPT_BYTES} UTF-8 bytes). Do not direct the subagent to .gemini or other credential/secret paths; use ${path.join(os.tmpdir(), "opencode")} or the workspace for temporary files.` },
          agent: { type: "string", ...(agents.length > 0 ? { enum: agents } : {}), description: `OpenCode subagent (${agents.join(", ")}).` },
          model: { type: "string", minLength: 3, maxLength: 160, description: 'Optional model override in "provider/model" or "provider/model#variant" format (required for subagents marked [requires model]). Set only when the user explicitly requests a model or approves a fallback. Must be a chat model and must not be an Antigravity Orchestrator model; look up exact IDs with tools.opencode.models and never guess an ID.' },
          sessionID: { ...sessionIdProp, description: "Child session ID to continue an earlier subagent conversation." },
        }, ["description", "prompt"]),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    {
      name: SUBAGENT_CANCEL_TOOL_NAME, title: "Subagent Cancel",
      description: "Cancel one running OpenCode subagent by child sessionID. Use only when the user asks, the task is no longer needed, or to stop a subagent before redirecting it; do not cancel a subagent merely because its tool-call count pauses during final synthesis.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", ...mcpObjectSchema({ sessionID: sessionIdProp }, ["sessionID"]) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
  ];
}

const CHILD_CANCEL_EVENTS: Record<string, readonly [string, string, boolean]> = {
  "session.execution.interrupted": ["CHILD_INTERRUPTED", "OpenCode subagent child session was interrupted", true],
  "session.execution.failed": ["CHILD_FAILED", "OpenCode subagent child session execution failed", true],
  "session.deleted": ["CHILD_DELETED", "OpenCode subagent child session was deleted", true],
  "session.revert.committed": ["CHILD_REVERTED", "OpenCode subagent child session was reverted", false],
  "session.archived": ["CHILD_ARCHIVED", "OpenCode subagent child session was archived", false],
  "session.moved": ["CHILD_MOVED", "OpenCode subagent child session was moved", false],
};

type StoredInterruptedRuns = { readonly status: "ok"; readonly savedAt: number; readonly updatedAt?: number; readonly reason?: "reload" | "shutdown"; readonly runs: unknown[] } | { readonly status: "missing" | "invalid" | "error" };

export class SubagentBroker {
  private readonly workspaceRoot: string;
  private readonly mcpServer: LoopbackMcpHttpServer<Capability>;
  private readonly runs = new Map<string, SubagentRun>();
  private readonly parentRuns = new Map<string, Set<string>>();
  private readonly childRuns = new Map<string, SubagentRun>();
  private readonly unsettledChildGuards = new Map<string, UnsettledChildGuard>();
  private readonly settledChildren = new Map<string, number>();
  private readonly reloadCancelledChildren = new Map<string, number>();
  private readonly revocationEpochs = new Map<string, number>();
  private readonly interruptedEpochs = new Map<string, number>();
  private readonly pendingReloadRuns = new Map<string, { readonly parentSessionID: string; readonly sessionID: string; readonly agent: string; readonly description: string; readonly readOnly: boolean; readonly parentCwd: string; readonly providerID: string; readonly model?: SubagentModel; readonly savedAt: number; readonly promptHash?: string; readonly resumedFrom?: "reload" | "restart"; resumedAnnounced?: boolean }>();
  private readonly reconcileInFlight = new Map<string, Promise<{ readonly listed: any[]; readonly listAttempted: boolean }>>();
  private hydrationPromise?: Promise<void>;
  private readonly completedRuns = new Map<string, { readonly parentSessionID: string; readonly status: "completed" | "failed" | "cancelled"; readonly error?: string; readonly finishedAt: number }>();
  private readonly agentCatalogCache = new Map<string, { expiresAt: number; data: AgentCatalogData }>();
  private readonly agentCatalogInFlight = new Map<string, Promise<AgentCatalogData>>();
  private agentCatalogGeneration = 0;
  private readonly registrations: { dispose(): Promise<void> | void }[] = [];
  private interruptedStorageChain: Promise<void> = Promise.resolve();
  private reloadCancelledStorageTail: Promise<void> = Promise.resolve();
  private reloadCancelledPersistPending = 0;
  private readonly workspaceInterruptedStorageKey: string;
  private readonly workspaceReloadCancelledStorageKey: string;
  private persistedInterruptedRunsPayload?: string;
  private persistedInterruptedRunsReason: "reload" | "shutdown" = "reload";
  private startPromise?: Promise<void>;
  private disposePromise?: Promise<void>;
  private started = false;
  private disposed = false;
  private resolveSessionProviderID?: (sessionID: string) => Promise<string | undefined>;
  private checkAgyModelBlocked?: (modelID: string) => string | undefined;
  private getChildAcpSessionID?: (sessionID: string) => string | undefined;
  private getChildAcpSessionIDs?: (sessionID: string) => readonly string[] | undefined;
  private onParentRunsDrainedCb?: (parentSessionID: string) => void;
  private readonly homeDir: string;

  constructor(
    private readonly ctx: SubagentContext,
    workspaceRoot: string,
    options?: {
      readonly resolveSessionProviderID?: (sessionID: string) => Promise<string | undefined>;
      readonly checkAgyModelBlocked?: (modelID: string) => string | undefined;
      readonly getChildAcpSessionID?: (sessionID: string) => string | undefined;
      readonly getChildAcpSessionIDs?: (sessionID: string) => readonly string[] | undefined;
      readonly onParentRunsDrained?: (parentSessionID: string) => void;
      readonly homeDir?: string;
    },
  ) {
    if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) throw new TypeError("SubagentBroker requires a workspace root");
    this.workspaceRoot = canonicalizePath(workspaceRoot);
    this.workspaceInterruptedStorageKey = this.storageKey(INTERRUPTED_SUBAGENT_RUNS_STORAGE_KEY);
    this.workspaceReloadCancelledStorageKey = this.storageKey(RELOAD_CANCELLED_CHILDREN_STORAGE_KEY);
    this.resolveSessionProviderID = options?.resolveSessionProviderID;
    this.checkAgyModelBlocked = options?.checkAgyModelBlocked;
    this.getChildAcpSessionID = options?.getChildAcpSessionID;
    this.getChildAcpSessionIDs = options?.getChildAcpSessionIDs;
    this.onParentRunsDrainedCb = options?.onParentRunsDrained;
    this.homeDir = options?.homeDir?.trim() ? options.homeDir.trim() : os.homedir();
    this.mcpServer = new LoopbackMcpHttpServer<Capability>({
      label: "SubagentBroker", maxBodyBytes: MAX_REQUEST_BYTES,
      formatError: (error) => sanitizeText(errorText(error)),
      onRpc: (cap, message, signal) => this.handleMcpRpc(cap, message, signal),
    });
  }

  get isEnabled(): boolean { return !this.disposed; }

  async start(): Promise<void> {
    if (this.disposed) throw new Error("Subagent broker has been shut down");
    if (this.started) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      try {
        const idlePromise = Promise.resolve()
          .then(() => this.ctx.session.hook("experimental.idle", (e) => this.handleChildIdle(e)))
          .then((reg) => (reg && typeof reg.dispose === "function" ? reg : undefined))
          .catch(() => undefined);
        const results = await Promise.allSettled([
          Promise.resolve().then(() => this.ctx.permission.hook("evaluate", (e) => this.evaluatePermission(e))),
          Promise.resolve().then(() => this.ctx.session.hook("context", (e) => this.prepareChildContext(e))),
          idlePromise,
          Promise.resolve().then(() => this.ctx.tool.hook("execute.before", (e) => this.beforeTool(e))),
        ]);
        for (const r of results) {
          if (r.status === "fulfilled" && r.value && typeof (r.value as any).dispose === "function") this.registrations.push(r.value as { dispose(): Promise<void> | void });
        }
        const failed = results.find((r) => r.status === "rejected");
        if (failed && failed.status === "rejected") throw failed.reason;
        await this.mcpServer.ensureStarted();
        if (this.disposed) throw new Error("Subagent broker has been shut down during startup");
        this.started = true;
      } catch (error) {
        await this.disposeHooks();
        throw error;
      }
    })();
    try { await this.startPromise; } finally { this.startPromise = undefined; }
  }

  private async resolveValidatedParent(parentSessionID: string, cwd: string, parentAgent?: string, activeModelID?: string) {
    if (!parentSessionID) throw new SubagentFailure("INVALID_PARENT", "A parent session ID is required");
    if (typeof cwd !== "string" || !cwd.trim()) throw new SubagentFailure("INVALID_WORKSPACE", "A workspace directory is required");
    const norm = await canonicalizeWorkspaceDirCached(cwd);
    if (!isPathInsideRoot(this.workspaceRoot, norm)) throw new SubagentFailure("INVALID_WORKSPACE", "OpenCode subagent directory is outside the plugin workspace");
    const activeTurnModelID = nonEmpty(activeModelID);
    const { info: parent, canonicalDir } = await this.revalidateParent({ parentSessionID, parentCwd: norm }, { parentCwdCanonical: true, ...(activeTurnModelID ? { resolvedProviderID: ACP_PROVIDER_ID, activeModelID: activeTurnModelID } : {}) });
    return { resolvedAgent: nonEmpty(parentAgent) || nonEmpty(parent.agent) || "build", boundCwd: canonicalDir, activeTurnModelID };
  }

  private revocationEpoch(parentSessionID: string): number {
    return this.revocationEpochs.get(parentSessionID) ?? 0;
  }

  private interruptedEpoch(sessionID: string): number {
    return this.interruptedEpochs.get(sessionID) ?? 0;
  }

  private bumpInterruptedEpoch(sessionID: string): void {
    if (!sessionID) return;
    this.interruptedEpochs.set(sessionID, this.interruptedEpoch(sessionID) + 1);
  }

  private assertRevocationUnchanged(parentSessionID: string, epoch: number): void {
    if (this.disposed) throw new SubagentFailure("DISPOSED", "Subagent broker has been shut down");
    if (this.revocationEpoch(parentSessionID) !== epoch) throw new SubagentFailure("REVOKED", "Subagent session access was revoked");
  }

  private capabilityOptions(parentSessionID: string, boundCwd: string, resolvedAgent: string, activeTurnModelID?: string, expectedRevocationEpoch?: number) {
    const activeModelID = nonEmpty(activeTurnModelID) || undefined;
    return {
      sessionID: parentSessionID, tokenEncoding: "base64url" as const,
      canReuse: (ex: Capability) => normalizePathKey(ex.cwd) === normalizePathKey(boundCwd) && ex.parentAgent === resolvedAgent && ex.activeTurnModelID === activeModelID,
      onBeforeRotate: () => { this.mcpServer.revokeSession(parentSessionID); },
      create: (base: McpSessionCapability): Capability => {
        if (expectedRevocationEpoch !== undefined) this.assertRevocationUnchanged(parentSessionID, expectedRevocationEpoch);
        return { ...base, parentSessionID, parentAgent: resolvedAgent, cwd: boundCwd, ...(activeModelID ? { activeTurnModelID: activeModelID } : {}) };
      },
    };
  }

  private assertCapabilityActive(capability: Capability): void {
    if (this.disposed) throw new SubagentFailure("DISPOSED", "Subagent broker has been shut down");
    assertCapabilityActive(this.mcpServer, capability, () => new SubagentFailure("DISPOSED", "Subagent broker has been shut down"), () => new SubagentFailure("REVOKED", "Subagent session access was revoked"));
  }

  private async withDisposedGuard<T>(fn: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new SubagentFailure("DISPOSED", "Subagent broker has been shut down");
    try { return await fn(); } catch (err) {
      if (this.disposed || this.mcpServer.disposed) throw new SubagentFailure("DISPOSED", "Subagent broker has been shut down");
      throw err;
    }
  }

  async issueCapability(parentSessionID: string, cwd: string, parentAgent?: string, activeModelID?: string): Promise<SubagentCapability> {
    if (this.disposed) throw new SubagentFailure("DISPOSED", "Subagent broker has been shut down");
    const revocationEpoch = this.revocationEpoch(parentSessionID);
    const { resolvedAgent, boundCwd, activeTurnModelID } = await this.resolveValidatedParent(parentSessionID, cwd, parentAgent, activeModelID);
    return this.withDisposedGuard(async () => {
      this.assertRevocationUnchanged(parentSessionID, revocationEpoch);
      const issued = await this.mcpServer.issueCapability(this.capabilityOptions(parentSessionID, boundCwd, resolvedAgent, activeTurnModelID, revocationEpoch));
      if (this.disposed || this.revocationEpoch(parentSessionID) !== revocationEpoch) {
        if (this.mcpServer.capabilities.get(parentSessionID)?.token === issued.token) this.mcpServer.revokeSession(parentSessionID);
        this.assertRevocationUnchanged(parentSessionID, revocationEpoch);
      }
      return { ...issued };
    });
  }

  async buildMcpServer(parentSessionID: string, cwd: string, parentAgent?: string, activeModelID?: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.isEnabled) return undefined;
    const revocationEpoch = this.revocationEpoch(parentSessionID);
    const { resolvedAgent, boundCwd, activeTurnModelID } = await this.resolveValidatedParent(parentSessionID, cwd, parentAgent, activeModelID);
    if (!this.isEnabled || this.revocationEpoch(parentSessionID) !== revocationEpoch) return undefined;
    const { subagents, failed } = await this.discoverSubagentsForParent(boundCwd, resolvedAgent);
    if (!this.isEnabled || this.revocationEpoch(parentSessionID) !== revocationEpoch) return undefined;
    if (failed) return undefined;
    if (subagents.size === 0) { await this.revokeSession(parentSessionID).catch(() => {}); return undefined; }
    await this.start();
    if (!this.isEnabled || this.revocationEpoch(parentSessionID) !== revocationEpoch) return undefined;
    let server: AcpHttpMcpServer | undefined;
    try {
      server = await this.mcpServer.issueSessionServer({ ...this.capabilityOptions(parentSessionID, boundCwd, resolvedAgent, activeTurnModelID, revocationEpoch), serverName: SUBAGENT_SERVER_NAME, returnUndefinedOnDisposed: true });
    } catch (err) {
      if (err instanceof SubagentFailure && err.code === "REVOKED") return undefined;
      throw err;
    }
    if (!this.isEnabled || this.revocationEpoch(parentSessionID) !== revocationEpoch) {
      const authValue = server?.headers.find((header) => header.name.toLowerCase() === "authorization")?.value ?? "";
      const token = authValue.replace(/^Bearer\s+/i, "");
      if (token && this.mcpServer.capabilities.get(parentSessionID)?.token === token) this.mcpServer.revokeSession(parentSessionID);
      return undefined;
    }
    return server;
  }

  consumeSettledChildIds(childSessionIDs: readonly string[]): Set<string> {
    this.pruneMapByAge(this.settledChildren, SETTLED_NOTICE_TTL_MS);
    return new Set(childSessionIDs.filter((id) => this.settledChildren.delete(id)));
  }

  private markSettledChild(childSessionID?: string): void {
    if (!childSessionID) return;
    this.pruneMapByAge(this.settledChildren, SETTLED_NOTICE_TTL_MS);
    this.settledChildren.set(childSessionID, Date.now());
  }

  cancelledNoticeSuppressionReason(childSessionID: string): "reload" | "active" | undefined {
    this.pruneMapByAge(this.reloadCancelledChildren, SHUTDOWN_RESUME_TTL_MS);
    if (this.reloadCancelledChildren.has(childSessionID)) return "reload";
    this.pruneMapByAge(this.pendingReloadRuns, SHUTDOWN_RESUME_TTL_MS, (r) => r.savedAt);
    if (this.pendingReloadRuns.has(childSessionID)) return "reload";
    if (this.childRuns.has(childSessionID)) return "active";
    return undefined;
  }

  shouldSuppressCancelledNotice(childSessionID: string): boolean {
    return this.cancelledNoticeSuppressionReason(childSessionID) !== undefined;
  }

  private storageKey = (base: string) => `${base}:${crypto.createHash("sha256").update(normalizePathKey(this.workspaceRoot)).digest("hex").slice(0, 16)}`;
  private interruptedRunsStorageKey = () => this.workspaceInterruptedStorageKey;
  private reloadCancelledStorageKey = () => this.workspaceReloadCancelledStorageKey;

  private persistReloadCancelledChildren(): Promise<void> {
    if (!this.ctx.storage) {
      this.pruneMapByAge(this.reloadCancelledChildren, SHUTDOWN_RESUME_TTL_MS);
      return Promise.resolve();
    }
    this.reloadCancelledPersistPending += 1;
    const step = this.reloadCancelledStorageTail.then(async () => {
      try {
        if (!this.ctx.storage) return;
        this.pruneMapByAge(this.reloadCancelledChildren, SHUTDOWN_RESUME_TTL_MS);
        const entries = [...this.reloadCancelledChildren.entries()].sort((a, b) => b[1] - a[1]).slice(0, 128) as Array<[string, number]>;
        const key = this.reloadCancelledStorageKey();
        if (entries.length === 0) await this.ctx.storage.remove(key).catch(() => {});
        else await this.ctx.storage.set(key, { savedAt: Date.now(), entries }).catch(() => {});
      } finally {
        this.reloadCancelledPersistPending -= 1;
      }
    });
    this.reloadCancelledStorageTail = step.then(() => undefined, () => undefined);
    return step;
  }

  private runMatchesWorkspace = (item: unknown) => {
    const dir = isPlainRecord(item) ? nonEmpty(item.parentCwd) : "";
    return Boolean(dir && normalizePathKey(canonicalizePath(dir)) === normalizePathKey(this.workspaceRoot));
  };

  private async readStoredInterruptedRuns(storageKey: string): Promise<StoredInterruptedRuns> {
    if (!this.ctx.storage) return { status: "missing" };
    let raw: unknown;
    try { raw = await this.ctx.storage.get(storageKey); } catch { return { status: "error" }; }
    if (raw === undefined || raw === null) return { status: "missing" };
    if (!isPlainRecord(raw) || typeof raw.savedAt !== "number" || !Number.isFinite(raw.savedAt) || !Array.isArray(raw.runs) || raw.runs.length === 0) return { status: "invalid" };
    const reason = raw.reason === "shutdown" ? "shutdown" : raw.reason === "reload" ? "reload" : undefined;
    const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : undefined;
    const ttlMs = reason === "shutdown" ? SHUTDOWN_RESUME_TTL_MS : RELOAD_RESUME_TTL_MS;
    const ttlAnchor = updatedAt ?? raw.savedAt;
    if (Date.now() - ttlAnchor > ttlMs) return { status: "invalid" };
    return { status: "ok", savedAt: raw.savedAt, ...(updatedAt !== undefined ? { updatedAt } : {}), ...(reason ? { reason } : {}), runs: raw.runs };
  }

  private async scanInterruptedRunSources(visitor: (storageKey: string, workspaceOnly: boolean) => Promise<void>): Promise<void> {
    if (this.disposed || !this.ctx.storage) return;
    for (const [key, wsOnly] of [[this.interruptedRunsStorageKey(), false], [INTERRUPTED_SUBAGENT_RUNS_STORAGE_KEY, true]] as const) {
      if (this.disposed) return;
      await visitor(key, wsOnly);
    }
  }

  hydrateReloadCancelledChildren(): Promise<void> {
    if (this.hydrationPromise) return this.hydrationPromise;
    const task = this.hydrateReloadCancelledChildrenInternal().catch(() => {});
    this.hydrationPromise = task;
    void task.finally(() => { if (this.hydrationPromise === task) this.hydrationPromise = undefined; });
    return task;
  }

  waitForHydration(): Promise<void> {
    return this.hydrationPromise ?? Promise.resolve();
  }

  private async hydrateReloadCancelledChildrenInternal(): Promise<void> {
    let reloadCancelledRaw: unknown;
    let workspaceRec: StoredInterruptedRuns | undefined;
    let legacyRec: StoredInterruptedRuns | undefined;
    const canRead = Boolean(this.ctx.storage) && !this.disposed;
    if (this.ctx.storage && !this.disposed) {
      try {
        [reloadCancelledRaw, workspaceRec, legacyRec] = await Promise.all([
          this.ctx.storage.get(this.reloadCancelledStorageKey()).catch(() => undefined),
          this.readStoredInterruptedRuns(this.interruptedRunsStorageKey()),
          this.readStoredInterruptedRuns(INTERRUPTED_SUBAGENT_RUNS_STORAGE_KEY),
        ]);
      } catch {}
    }
    if (canRead && isPlainRecord(reloadCancelledRaw) && Array.isArray(reloadCancelledRaw.entries)) {
      const now = Date.now();
      for (const entry of reloadCancelledRaw.entries) {
        if (!Array.isArray(entry) || entry.length < 2 || typeof entry[0] !== "string" || !entry[0] || typeof entry[1] !== "number" || !Number.isFinite(entry[1])) continue;
        if (now - entry[1] > SHUTDOWN_RESUME_TTL_MS) continue;
        const existing = this.reloadCancelledChildren.get(entry[0]);
        if (existing === undefined || entry[1] > existing) this.reloadCancelledChildren.set(entry[0], entry[1]);
      }
    }
    const applyInterruptedRuns = (rec: StoredInterruptedRuns | undefined, wsOnly: boolean): void => {
      if (!rec || rec.status !== "ok") return;
      this.pruneMapByAge(this.reloadCancelledChildren, SHUTDOWN_RESUME_TTL_MS);
      this.pruneMapByAge(this.pendingReloadRuns, SHUTDOWN_RESUME_TTL_MS, (r) => r.savedAt);
      const now = Date.now();
      for (const item of rec.runs) {
        if (!isPlainRecord(item) || (wsOnly && !this.runMatchesWorkspace(item))) continue;
        const childID = nonEmpty(item.childSessionID);
        if (childID) {
          if (item.awaitingBackground !== true) this.reloadCancelledChildren.set(childID, now);
          const parentID = nonEmpty(item.parentSessionID), agent = nonEmpty(item.agent);
          if (parentID && agent) {
            const parsedModel = parseModelObject(item.model);
            this.pendingReloadRuns.set(childID, {
              parentSessionID: parentID,
              sessionID: childID,
              agent,
              description: nonEmpty(item.description) || "Resumed subagent task",
              readOnly: isReadOnlySubagent(item.readOnly, agent),
              parentCwd: nonEmpty(item.parentCwd) || this.workspaceRoot,
              providerID: parsedModel?.providerID ?? "",
              ...(parsedModel ? { model: parsedModel } : {}),
              savedAt: now,
              ...(nonEmpty(item.promptHash) ? { promptHash: nonEmpty(item.promptHash) } : {}),
              resumedFrom: rec.reason === "shutdown" ? "restart" : "reload",
              resumedAnnounced: false,
            });
          }
        }
      }
    };
    if (!this.disposed) applyInterruptedRuns(workspaceRec, false);
    if (!this.disposed) applyInterruptedRuns(legacyRec, true);
    if (!this.disposed && this.persistedInterruptedRunsPayload === undefined && this.pendingReloadRuns.size === 0 && (workspaceRec?.status === "missing" || workspaceRec?.status === "invalid") && (legacyRec?.status === "missing" || legacyRec?.status === "invalid")) {
      this.persistedInterruptedRunsPayload = "[]";
    }
    if (this.reloadCancelledChildren.size > 0) await this.persistReloadCancelledChildren();
  }

  hasActiveRuns = (parentSessionID: string) => (this.parentRuns.get(parentSessionID)?.size ?? 0) > 0;

  setOnParentRunsDrained(callback?: (parentSessionID: string) => void): void {
    this.onParentRunsDrainedCb = callback;
  }

  private collectOtherActiveRuns(parentSessionID: string, completedChildIds: readonly string[]): Array<{ readonly sessionID?: string; readonly agent: string; readonly description: string }> {
    const ids = this.parentRuns.get(parentSessionID), completed = new Set(completedChildIds), out: Array<{ readonly sessionID?: string; readonly agent: string; readonly description: string }> = [];
    if (!ids?.size) return out;
    for (const id of ids) {
      const r = this.runs.get(id); if (r && !r.childSettled && !r.awaitingBackground && (!r.childSessionID || !completed.has(r.childSessionID))) out.push({ ...(r.childSessionID ? { sessionID: r.childSessionID } : {}), agent: r.agent, description: r.description });
    }
    return out;
  }
  countOtherActiveRuns(parentSessionID: string, completedChildIds: readonly string[]): number { return this.collectOtherActiveRuns(parentSessionID, completedChildIds).length; }
  listOtherActiveRuns(parentSessionID: string, completedChildIds: readonly string[]): ReadonlyArray<{ readonly sessionID?: string; readonly agent: string; readonly description: string }> { return this.collectOtherActiveRuns(parentSessionID, completedChildIds); }
  hasOtherActiveRuns(parentSessionID: string, completedChildIds: readonly string[]): boolean { return this.collectOtherActiveRuns(parentSessionID, completedChildIds).length > 0; }

  listActiveRuns(parentSessionID: string): ReadonlyArray<{ readonly sessionID: string; readonly agent: string; readonly description: string }> {
    this.pruneMapByAge(this.pendingReloadRuns, SHUTDOWN_RESUME_TTL_MS, (r) => r.savedAt);
    const out: Array<{ readonly sessionID: string; readonly agent: string; readonly description: string }> = [];
    const seen = new Set<string>();
    for (const id of this.parentRuns.get(parentSessionID) ?? []) {
      const r = this.runs.get(id);
      if (!r || r.childSettled || !r.childSessionID || seen.has(r.childSessionID)) continue;
      seen.add(r.childSessionID);
      out.push({ sessionID: r.childSessionID, agent: r.agent, description: r.description });
    }
    for (const p of this.pendingReloadRuns.values()) {
      if (p.parentSessionID !== parentSessionID || seen.has(p.sessionID)) continue;
      seen.add(p.sessionID);
      out.push({ sessionID: p.sessionID, agent: p.agent, description: p.description });
    }
    return out;
  }

  resumedRunOrigin(childSessionID: string): "reload" | "restart" | undefined {
    this.pruneMapByAge(this.pendingReloadRuns, SHUTDOWN_RESUME_TTL_MS, (r) => r.savedAt);
    return this.childRuns.get(childSessionID)?.resumedFrom ?? this.pendingReloadRuns.get(childSessionID)?.resumedFrom;
  }

  hasUnannouncedResumedRuns(parentSessionID: string): boolean {
    this.pruneMapByAge(this.pendingReloadRuns, SHUTDOWN_RESUME_TTL_MS, (r) => r.savedAt);
    for (const id of this.parentRuns.get(parentSessionID) ?? []) {
      const r = this.runs.get(id);
      if (r && !r.childSettled && r.resumedFrom !== undefined && r.resumedAnnounced !== true) return true;
    }
    for (const p of this.pendingReloadRuns.values()) {
      if (p.parentSessionID === parentSessionID && p.resumedFrom !== undefined && p.resumedAnnounced !== true) return true;
    }
    return false;
  }

  markResumedRunsAnnounced(parentSessionID: string, sessionIDs?: readonly string[]): void {
    const filter = sessionIDs ? new Set(sessionIDs) : undefined;
    for (const id of this.parentRuns.get(parentSessionID) ?? []) {
      const r = this.runs.get(id);
      if (!r || r.childSettled || r.resumedFrom === undefined) continue;
      if (filter && (!r.childSessionID || !filter.has(r.childSessionID))) continue;
      r.resumedAnnounced = true;
    }
    for (const p of this.pendingReloadRuns.values()) {
      if (p.parentSessionID !== parentSessionID || p.resumedFrom === undefined) continue;
      if (filter && !filter.has(p.sessionID)) continue;
      p.resumedAnnounced = true;
    }
  }

  private async filterWorkspaceChildCandidates(
    sessions: readonly any[],
    parentSessionID: string,
    include: (child: any) => boolean,
  ): Promise<Array<{ readonly child: any; readonly subMeta: Record<string, unknown>; readonly canonicalDir?: string }>> {
    const candidates: Array<{ readonly child: any; readonly subMeta: Record<string, unknown>; readonly canonicalDir?: string }> = [];
    const uniqueDirs = new Map<string, string>();
    for (const child of sessions) {
      if (typeof child?.id !== "string" || !child.id || child.parentID !== parentSessionID || child.time?.archived || !include(child)) continue;
      const subMeta = isPlainRecord(child.metadata?.opencodeAgyClientSubagent) ? child.metadata.opencodeAgyClientSubagent : undefined;
      if (!subMeta || (subMeta.parentSessionID && subMeta.parentSessionID !== parentSessionID)) continue;
      candidates.push({ child, subMeta });
      const dir = child.location?.directory;
      if (typeof dir === "string") uniqueDirs.set(normalizePathKey(dir), dir);
    }
    if (candidates.length === 0) return [];
    const canonicalDirs = new Map<string, string>();
    await Promise.all([...uniqueDirs.entries()].map(async ([key, dir]) => { canonicalDirs.set(key, await canonicalizeWorkspaceDirCached(dir)); }));
    const out: Array<{ readonly child: any; readonly subMeta: Record<string, unknown>; readonly canonicalDir?: string }> = [];
    for (const candidate of candidates) {
      const dir = candidate.child.location?.directory;
      if (typeof dir !== "string") { out.push(candidate); continue; }
      const canonicalDir = canonicalDirs.get(normalizePathKey(dir))!;
      if (isPathInsideRoot(this.workspaceRoot, canonicalDir)) out.push({ ...candidate, canonicalDir });
    }
    return out;
  }

  private async reconcileActiveRunsWithListed(parentSessionID: string): Promise<{ readonly listed: any[]; readonly listAttempted: boolean }> {
    if (this.disposed || !parentSessionID) return { listed: [], listAttempted: false };
    const sessionApi = this.ctx.session as any;
    if (typeof sessionApi.list !== "function") return { listed: [], listAttempted: false };
    const inflight = this.reconcileInFlight.get(parentSessionID);
    if (inflight) return inflight;
    let task: Promise<{ readonly listed: any[]; readonly listAttempted: boolean }>;
    task = (async () => {
      const revocationEpoch = this.revocationEpoch(parentSessionID);
      const interruptedEpoch = this.interruptedEpoch(parentSessionID);
      const parentAborted = () => this.disposed || this.revocationEpoch(parentSessionID) !== revocationEpoch || this.interruptedEpoch(parentSessionID) !== interruptedEpoch;
      await this.hydrationPromise?.catch(() => {});
      if (parentAborted()) return { listed: [], listAttempted: false };
      const listed = await this.withTimeout(Promise.resolve(sessionApi.list({ parentID: parentSessionID, archived: false, limit: 50 })), 2_000).catch(() => undefined);
      const sessions = Array.isArray(listed) ? listed : Array.isArray((listed as any)?.data) ? (listed as any).data : [];
      if (parentAborted()) return { listed: sessions, listAttempted: true };
      const candidates = await this.filterWorkspaceChildCandidates(sessions, parentSessionID, (child) => isChildSessionBusy(child) && !this.childRuns.has(child.id));
      if (parentAborted()) return { listed: sessions, listAttempted: true };
      const adoptedSyncs: Promise<void>[] = [];
      let parentResultPromise: Promise<{ readonly info: SessionInfo; readonly canonicalDir: string } | undefined> | undefined;
      for (const { child, subMeta, canonicalDir } of candidates) {
        const agent = nonEmpty(subMeta.agent) || nonEmpty(child.agent);
        const model = tryParseSubagentModel(subMeta.model) ?? parseModelObject(child.model);
        const description = nonEmpty(subMeta.description) || nonEmpty(child.title) || "Resumed subagent task";
        const promptHash = nonEmpty(subMeta.promptHash) || undefined;
        if (!agent || !model || !isAllowedSubagentModel(model)) continue;
        if (this.detectChildDrift({ agent, model }, child)) continue;
        await this.start();
        if (parentAborted()) return { listed: sessions, listAttempted: true };
        if (this.childRuns.has(child.id)) continue;
        parentResultPromise ??= (async () => {
          const resolvedProv = this.resolveSessionProviderID ? await this.resolveSessionProviderID(parentSessionID).catch(() => undefined) : undefined;
          const parentInfo = await this.withTimeout(Promise.resolve(this.ctx.session.get({ sessionID: parentSessionID })), 2_000).catch(() => undefined);
          const parentCwd = nonEmpty(parentInfo?.location?.directory) || this.workspaceRoot;
          return this.revalidateParent({ parentSessionID, parentCwd }, { resolvedProviderID: resolvedProv, revokeOnFailure: false, prefetchedInfo: parentInfo ?? null }).catch(() => undefined);
        })();
        const parentResult = await parentResultPromise;
        if (parentAborted()) return { listed: sessions, listAttempted: true };
        if (!parentResult) return { listed: sessions, listAttempted: true };
        const childDir = child.location?.directory;
        if (typeof childDir === "string" && childDir.trim()) {
          const canonicalChildDir = canonicalDir ?? await canonicalizePathAsync(childDir);
          if (parentAborted()) return { listed: sessions, listAttempted: true };
          if (!isPathInsideRoot(this.workspaceRoot, canonicalChildDir) || !isPathInsideRoot(parentResult.canonicalDir, canonicalChildDir)) continue;
        }
        if (this.childRuns.has(child.id)) continue;
        if (parentAborted()) return { listed: sessions, listAttempted: true };
        const parentInfo = parentResult.info;
        const parentAgent = nonEmpty(parentInfo.agent) || "build";
        const parentCwd = nonEmpty(parentInfo.location?.directory) || this.workspaceRoot;
        const run = this.beginRun({ parentSessionID, parentAgent, cwd: parentCwd }, description, { id: agent, model, readOnly: isReadOnlySubagent(subMeta.readOnly, agent), description: "" }, { runID: nonEmpty(subMeta.runID) || undefined, continueSessionID: child.id, childSessionID: child.id, detached: true, promptHash });
        this.unsettledChildGuards.delete(child.id);
        run.promptDispatched = true;
        const pending = this.pendingReloadRuns.get(child.id);
        if (pending?.resumedFrom) {
          run.resumedFrom = pending.resumedFrom;
          run.resumedAnnounced = pending.resumedAnnounced === true;
        }
        this.pendingReloadRuns.delete(child.id);
        run.completionPromise = this.completeBackgroundRun(run, child.id, 0);
        adoptedSyncs.push(this.syncAdoptedChild(run, child, parentInfo));
      }
      await Promise.all(adoptedSyncs);
      return { listed: sessions, listAttempted: true };
    })().finally(() => {
      if (this.reconcileInFlight.get(parentSessionID) === task) this.reconcileInFlight.delete(parentSessionID);
    });
    this.reconcileInFlight.set(parentSessionID, task);
    return task;
  }

  async reconcileActiveRuns(parentSessionID: string): Promise<void> {
    await this.reconcileActiveRunsWithListed(parentSessionID);
  }

  async findPendingParentSubagentWork(
    parentSessionID: string,
    options?: { readonly prompt?: readonly any[]; readonly sinceMs?: number },
  ): Promise<ReadonlyArray<{ readonly sessionID: string; readonly agent: string; readonly description: string }>> {
    if (this.disposed || !parentSessionID) return [];
    await this.hydrationPromise?.catch(() => {});
    const sessionApi = this.ctx.session as any;
    if (typeof sessionApi.list !== "function") return [...this.listActiveRuns(parentSessionID)];
    const [reconciled, contextRaw] = await Promise.all([
      this.reconcileActiveRunsWithListed(parentSessionID).catch(() => ({ listed: [] as any[], listAttempted: false })),
      typeof sessionApi.context === "function"
        ? this.withTimeout(Promise.resolve(sessionApi.context({ sessionID: parentSessionID })), 2_000).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    const out: Array<{ readonly sessionID: string; readonly agent: string; readonly description: string }> = [...this.listActiveRuns(parentSessionID)];
    const seen = new Set(out.map((r) => r.sessionID));
    const sessions: any[] = reconciled.listAttempted
      ? reconciled.listed
      : await this.withTimeout(Promise.resolve(sessionApi.list({ parentID: parentSessionID, archived: false, limit: 50 })), 2_000)
          .then((r: any) => (Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : []))
          .catch(() => []);
    const contextMsgs: any[] = Array.isArray(contextRaw) ? contextRaw : Array.isArray((contextRaw as any)?.data) ? (contextRaw as any).data : [];
    const extractText = (m: any): string => typeof m?.text === "string" ? m.text : typeof m?.content === "string" ? m.content
      : Array.isArray(m?.content) ? m.content.flatMap((p: any) => (p?.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n")
      : "";
    let lastAssistantIdx = -1;
    for (let i = contextMsgs.length - 1; i >= 0; i--) {
      const m = contextMsgs[i];
      if (m?.type === "assistant" && !isLocalStatusMessage(m)) { lastAssistantIdx = i; break; }
    }
    const lastMsg = lastAssistantIdx >= 0 ? contextMsgs[lastAssistantIdx] : undefined;
    const lastAssistantTs = [lastMsg?.time?.created, lastMsg?.time?.completed, lastMsg?.time?.updated, lastMsg?.createdAt]
      .find((v): v is number => typeof v === "number" && Number.isFinite(v));
    const deliveredAfterLastAssistant = new Set<string>();
    const scanText = (text: string) => {
      for (const tag of parseBackgroundResultTags(text)) {
        if (tag.kind === "subagent" && tag.sessionID && tag.state !== "running") deliveredAfterLastAssistant.add(tag.sessionID);
      }
    };
    if (lastAssistantIdx >= 0) {
      for (let i = lastAssistantIdx + 1; i < contextMsgs.length; i++) scanText(extractText(contextMsgs[i]));
    }
    if (Array.isArray(options?.prompt)) {
      for (let i = options.prompt.length - 1; i >= 0; i--) {
        const promptMsg: any = options.prompt[i];
        if (promptMsg?.role === "system" || promptMsg?.type === "system") continue;
        if (promptMsg?.role !== "user" && promptMsg?.type !== "user") break;
        scanText(extractText(promptMsg));
      }
    }
    const sinceMs = typeof options?.sinceMs === "number" && Number.isFinite(options.sinceMs) ? options.sinceMs : undefined;
    const cutoffMs = lastAssistantTs !== undefined && sinceMs !== undefined ? Math.min(lastAssistantTs, sinceMs) : (lastAssistantTs ?? sinceMs);
    const now = Date.now();
    const candidates = await this.filterWorkspaceChildCandidates(sessions, parentSessionID, (child) => !seen.has(child.id));
    for (const { child, subMeta } of candidates) {
      const agent = nonEmpty(subMeta.agent) || nonEmpty(child.agent) || "subagent";
      const description = nonEmpty(subMeta.description) || nonEmpty(child.title) || "Background task";
      if (isChildSessionBusy(child)) { out.push({ sessionID: child.id, agent, description }); seen.add(child.id); continue; }
      const childFinishedAt = typeof child.time?.idle === "number" && Number.isFinite(child.time.idle) ? child.time.idle : (typeof child.time?.updated === "number" && Number.isFinite(child.time.updated) ? child.time.updated : undefined);
      if (childFinishedAt === undefined) continue;
      if (now - childFinishedAt > RECENT_UNDELIVERED_RESULT_WINDOW_MS) continue;
      if (childFinishedAt < (cutoffMs ?? (now - RECENT_UNDELIVERED_RESULT_WINDOW_MS))) continue;
      if (deliveredAfterLastAssistant.has(child.id)) continue;
      out.push({ sessionID: child.id, agent, description });
      seen.add(child.id);
    }
    return out;
  }

  private findDuplicateActiveRun(parentSessionID: string, agent: string, description: string, promptHash?: string): { readonly sessionID?: string; readonly agent: string; readonly description: string } | undefined {
    const normDesc = normalizeRunDescription(description);
    const matches = (entry: { readonly description: string; readonly promptHash?: string }) =>
      normalizeRunDescription(entry.description) === normDesc || Boolean(promptHash && entry.promptHash && entry.promptHash === promptHash);
    for (const id of this.parentRuns.get(parentSessionID) ?? []) {
      const r = this.runs.get(id);
      if (!r || r.childSettled || r.agent !== agent) continue;
      if (matches(r)) return { ...(r.childSessionID ? { sessionID: r.childSessionID } : {}), agent: r.agent, description: r.description };
    }
    this.pruneMapByAge(this.pendingReloadRuns, SHUTDOWN_RESUME_TTL_MS, (r) => r.savedAt);
    for (const p of this.pendingReloadRuns.values()) {
      if (p.parentSessionID !== parentSessionID || p.agent !== agent) continue;
      if (matches(p)) return { sessionID: p.sessionID, agent: p.agent, description: p.description };
    }
    return undefined;
  }

  private duplicateActiveRunFailure(dup: { readonly sessionID?: string; readonly agent: string; readonly description: string }): SubagentFailure {
    return new SubagentFailure("DUPLICATE_ACTIVE_RUN", `Duplicate subagent launch blocked: an active ${dup.agent} subagent is already running for this task (sessionID: ${dup.sessionID ?? "starting"}, description: "${dup.description}"). Wait for its <background-result kind="subagent">, or call opencode-subagent cancel with its sessionID before starting a replacement.`);
  }

  ownsChildSession(parentSessionID: string, childSessionID: string): boolean {
    if (this.childRuns.get(childSessionID)?.parentSessionID === parentSessionID) return true;
    if (this.unsettledGuard(childSessionID)?.parentSessionID === parentSessionID) return true;
    this.pruneMapByAge(this.completedRuns, COMPLETED_RUN_TTL_MS, (rec) => rec.finishedAt);
    return this.completedRuns.get(childSessionID)?.parentSessionID === parentSessionID;
  }

  private unsettledGuard(sessionID: string): UnsettledChildGuard | undefined {
    this.pruneMapByAge(this.unsettledChildGuards, UNSETTLED_GUARD_TTL_MS, (guard) => guard.retainedAt);
    return this.unsettledChildGuards.get(sessionID);
  }

  private retainUnsettledGuard(run: SubagentRun, childSessionID: string): void {
    this.unsettledChildGuards.delete(childSessionID);
    this.unsettledChildGuards.set(childSessionID, {
      runID: run.runID, parentSessionID: run.parentSessionID, parentCwd: run.parentCwd, readOnly: run.readOnly,
      model: run.model, childSessionID, retainedAt: Date.now(),
    });
    this.pruneMapByAge(this.unsettledChildGuards, UNSETTLED_GUARD_TTL_MS, (guard) => guard.retainedAt);
  }

  private resolveGuardedChildRun(sessionID: string): ChildGuardRun | undefined {
    const active = this.childRuns.get(sessionID);
    if (active) return active;
    const unsettled = this.unsettledGuard(sessionID);
    if (unsettled) return unsettled;
    const pending = this.pendingReloadRuns.get(sessionID);
    return pending ? { parentCwd: pending.parentCwd, readOnly: pending.readOnly, model: { providerID: pending.providerID }, childSessionID: pending.sessionID } : undefined;
  }

  isChildSession = (sessionID: string): boolean => Boolean(sessionID && this.resolveGuardedChildRun(sessionID));

  isReadOnlyChildSession = (sessionID: string): boolean => this.resolveGuardedChildRun(sessionID)?.readOnly === true;

  private pruneMapByAge<V>(map: Map<string, V>, ttlMs: number, getTime: (val: V) => number = (v) => v as unknown as number): void {
    const now = Date.now();
    for (const [id, val] of map) if (now - getTime(val) > ttlMs) map.delete(id);
    while (map.size > MAX_TRACKED_RECORDS) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      map.delete(oldest);
    }
  }

  private async resolveModelEnvironment(cwd: string) {
    const [defRes, listRes] = await Promise.all([
      Promise.resolve(this.ctx.model.default({ location: { directory: cwd } })).catch(() => undefined),
      Promise.resolve(this.ctx.model.list({ location: { directory: cwd }, types: ["chat"] })).catch(() => undefined),
    ]);
    const rawDefault = parseModelObject(defRes?.data);
    const defaultModel = rawDefault && isAllowedSubagentModel(rawDefault) ? rawDefault : undefined;
    const rawList = Array.isArray(listRes?.data) ? (listRes.data as readonly any[]) : undefined;
    const chatModels: readonly ChatModelInfo[] | undefined = rawList && rawList.length > 0
      ? rawList.flatMap((e: any) => {
          if (!isPlainRecord(e) || e.enabled === false || (typeof e.type === "string" && e.type !== "chat")) return [];
          const parsed = parseModelObject(e);
          return parsed && isAllowedSubagentModel(parsed) ? [{ providerID: parsed.providerID, id: parsed.id, variants: extractModelVariants(e.variants) }] : [];
        })
      : undefined;
    const hasChatModels = (chatModels ? chatModels.length > 0 : false) || defaultModel !== undefined;
    return { defaultModel, hasChatModels, chatModels };
  }

  private discoverAgentCatalog(cwd: string): Promise<AgentCatalogData> {
    const key = normalizePathKey(path.resolve(cwd)), cached = this.agentCatalogCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.data);
    if (cached) this.agentCatalogCache.delete(key);
    const inflight = this.agentCatalogInFlight.get(key);
    if (inflight) return inflight;
    const generation = this.agentCatalogGeneration;
    const promise = (async () => {
      try {
        const [{ defaultModel, hasChatModels, chatModels }, res] = await Promise.all([
          this.resolveModelEnvironment(cwd),
          this.ctx.agent.list({ location: { directory: cwd } }),
        ]);
        const subagents = new Map<string, SubagentTarget>(), primaryAgents = new Map<string, PrimaryAgentPolicy>();
        for (const entry of res?.data ?? []) {
          const id = nonEmpty(entry?.id);
          if (!id || !AGENT_ID_PATTERN.test(id)) continue;
          const permissions: ReadonlyArray<AgentPermissionRule> = Array.isArray(entry.permissions) ? entry.permissions : [];
          if (entry.mode === "primary" || entry.mode === "all") {
            primaryAgents.set(id, { permissions, hasExplicitSubagentPolicy: permissions.some((p) => typeof p?.action === "string" && p.action.trim().toLowerCase() === "subagent") });
          }
          if (entry.hidden === true || entry.mode === "primary") continue;
          const configuredModel = parseModelObject(entry.model);
          if (configuredModel && !isAllowedSubagentModel(configuredModel)) continue;
          const model = configuredModel ?? defaultModel;
          if (!model && !hasChatModels) continue;
          subagents.set(id, { id, ...(model ? { model } : {}), readOnly: id === "explore" || evaluateExplicitPermission(permissions, "edit", "*") === "deny", description: sanitizeText(String(entry?.description ?? "").replace(/\s+/g, " "), [], 160) });
        }
        const data: AgentCatalogData = { subagents, primaryAgents, chatModels, filteredByParent: new Map() };
        if (this.agentCatalogGeneration === generation) {
          setBoundedMapEntry(this.agentCatalogCache, key, { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, data }, MAX_TRACKED_RECORDS);
        }
        return data;
      } catch {
        return { subagents: new Map<string, SubagentTarget>(), primaryAgents: new Map<string, PrimaryAgentPolicy>(), chatModels: undefined, failed: true, filteredByParent: new Map() };
      }
    })().finally(() => {
      if (this.agentCatalogInFlight.get(key) === promise) this.agentCatalogInFlight.delete(key);
    });
    this.agentCatalogInFlight.set(key, promise);
    return promise;
  }

  private async discoverSubagentsForParent(cwd: string, parentAgent: string) {
    const catalog = await this.discoverAgentCatalog(cwd), primary = catalog.primaryAgents.get(parentAgent), failed = catalog.failed === true;
    if (failed || !primary?.hasExplicitSubagentPolicy) return { subagents: catalog.subagents, primary, chatModels: catalog.chatModels, failed };
    let filtered = catalog.filteredByParent.get(parentAgent);
    if (!filtered) {
      filtered = new Map([...catalog.subagents].filter(([id]) => evaluateExplicitPermission(primary.permissions, "subagent", id) !== "deny"));
      catalog.filteredByParent.set(parentAgent, filtered);
    }
    return { subagents: filtered, primary, chatModels: catalog.chatModels, failed };
  }

  private activeParentRuns = (parentID: string) => [...(this.parentRuns.get(parentID) ?? [])].map((id) => this.runs.get(id)).filter((r): r is SubagentRun => Boolean(r));

  async revokeSession(parentSessionID: string, options?: { readonly cancelActiveRuns?: boolean }): Promise<void> {
    this.revocationEpochs.set(parentSessionID, this.revocationEpoch(parentSessionID) + 1);
    this.mcpServer.revokeSession(parentSessionID);
    if (options?.cancelActiveRuns === false) return;
    const runs = this.activeParentRuns(parentSessionID);
    if (runs.length > 0) await Promise.allSettled(runs.map((r) => this.cancelRun(r, "REVOKED", "Subagent session access was revoked")));
  }

  private hasRunningBackgroundWork(run: SubagentRun): boolean {
    return run.idleHasBackground === true || run.backgroundJobs.size > 0 || run.activeJobs.size > 0;
  }

  private wakeBackground(run: SubagentRun): void { const wake = run.wakeBackgroundWait; run.wakeBackgroundWait = undefined; wake?.(); }

  private handleChildIdle(event: any): void {
    const sessionID = nonEmpty(event?.sessionID);
    const run = sessionID ? this.childRuns.get(sessionID) : undefined;
    if (!run || run.controller.signal.aborted || run.childSettled) return;
    run.backgroundJobs.clear();
    for (const item of Array.isArray(event?.background) ? event.background : []) {
      if (!isPlainRecord(item)) continue;
      const kind = nonEmpty(item.kind), key = backgroundJobKey(kind, item);
      if (!key) continue;
      if (kind === "shell") {
        const shellID = nonEmpty(item.shellID);
        if (!run.persistentShellIds.has(shellID)) run.backgroundJobs.set(key, { kind, label: nonEmpty(item.command) || shellID, shellID });
      } else if (kind === "codemode") run.backgroundJobs.set(key, { kind, label: nonEmpty(item.jobID) });
      else if (kind === "subagent") run.backgroundJobs.set(key, { kind, label: nonEmpty(item.description) || nonEmpty(item.agent) || nonEmpty(item.childSessionID) });
      else run.backgroundJobs.set(key, { kind, label: nonEmpty(item.path) });
    }
    if (run.backgroundJobs.size > 0) {
      run.idleHasBackground = true;
      run.awaitingBackground = true;
      return;
    }
    run.idleHasBackground = false;
    run.awaitingBackground = false;
    run.activeJobs.clear();
    run.wokenByJobEnd = false;
    this.wakeBackground(run);
  }

  private handleJobUpdated(data: Record<string, unknown> | undefined): void {
    const info = isPlainRecord(data?.info) ? data.info : undefined;
    const sid = nonEmpty(info?.sessionID);
    const jobId = nonEmpty(info?.id);
    const kind = nonEmpty(info?.kind);
    const status = nonEmpty(info?.status);
    const run = sid ? this.childRuns.get(sid) : undefined;
    if (!run || !jobId || run.controller.signal.aborted || run.childSettled) return;
    const shellID = kind === "shell" ? nonEmpty(info?.shellID) : "";
    if (kind === "shell" && info?.persistent === true) {
      if (shellID) {
        run.persistentShellIds.add(shellID);
        run.backgroundJobs.delete(`shell:${shellID}`);
      }
      run.activeJobs.delete(jobId);
      if (run.awaitingBackground && run.activeJobs.size === 0 && run.backgroundJobs.size === 0) {
        run.idleHasBackground = false;
        run.awaitingBackground = false;
        this.wakeBackground(run);
      }
      return;
    }
    if (status === "running") {
      run.activeJobs.set(jobId, {
        kind: kind || "job",
        label: nonEmpty(info?.command) || nonEmpty(info?.description) || nonEmpty(info?.path) || jobId,
        ...(shellID ? { shellID } : {}),
      });
      return;
    }
    run.activeJobs.delete(jobId);
    const jobKey = backgroundJobKey(kind, { shellID, childSessionID: info?.childSessionID, path: info?.path }, jobId);
    if (jobKey) run.backgroundJobs.delete(jobKey);
    if (run.awaitingBackground && run.activeJobs.size === 0 && run.backgroundJobs.size === 0) {
      run.idleHasBackground = false;
      run.wokenByJobEnd = true;
      this.wakeBackground(run);
    }
  }

  async handleEvent(event: { readonly type: string; readonly data?: unknown }): Promise<void> {
    if (this.disposed || typeof event?.type !== "string") return;
    const { type } = event;
    const data = isPlainRecord(event?.data) ? event.data : undefined;
    if (["agent.updated", "model.updated", "provider.updated", "config.updated"].includes(type)) {
      this.agentCatalogGeneration += 1;
      this.agentCatalogCache.clear();
      this.agentCatalogInFlight.clear();
      return;
    }
    if (type === "experimental.job.updated") { this.handleJobUpdated(data); return; }
    if (!data || typeof data.sessionID !== "string" || !data.sessionID) return;
    const sessionID = data.sessionID;

    if (type === "session.forked") {
      const run = this.childRuns.get(typeof data.parentID === "string" ? data.parentID : "") ?? this.childRuns.get(sessionID);
      if (!run) return;
      await this.cancelRun(run, "CHILD_FORKED", "OpenCode subagent child session was forked");
      if (sessionID !== run.childSessionID) await this.withTimeout(Promise.resolve(this.ctx.session.remove({ sessionID })), CHILD_SETTLE_MS).catch(() => {});
      return;
    }

    const childRun = this.childRuns.get(sessionID);
    if (type === "session.deleted") this.unsettledChildGuards.delete(sessionID);
    if (type === "session.execution.interrupted" && data.reason !== "shutdown") {
      const reloadCancelledAt = this.reloadCancelledChildren.get(sessionID);
      if (reloadCancelledAt !== undefined && Date.now() - reloadCancelledAt <= RELOAD_INTERRUPT_ECHO_GRACE_MS && (!childRun || childRun.detached)) {
        return;
      }
      this.bumpInterruptedEpoch(sessionID);
      if (this.pendingReloadRuns.size > 0 || (Boolean(this.ctx.storage) && this.persistedInterruptedRunsPayload !== "[]")) {
        await this.dropPersistedInterruptedRuns((item) => nonEmpty(item.childSessionID) === sessionID || nonEmpty(item.parentSessionID) === sessionID);
      }
    } else if (type === "session.execution.failed") {
      this.bumpInterruptedEpoch(sessionID);
    }

    const pendingReload = childRun ? undefined : this.pendingReloadRuns.get(sessionID);
    if (pendingReload) {
      const selectedModel = type === "session.model.selected" ? parseModelObject(data.model) : undefined;
      const agentDrift = type === "session.agent.selected" || (typeof data.agent === "string" && data.agent !== "" && data.agent !== pendingReload.agent);
      const nextAgent = type === "session.agent.selected" ? nonEmpty(data.agent) : agentDrift ? String(data.agent) : pendingReload.agent;
      const drift = agentDrift
        ? !nextAgent || nextAgent !== pendingReload.agent
        : type === "session.model.selected"
          ? !selectedModel || !isAllowedSubagentModel(selectedModel) || (pendingReload.model ? !isModelSame(pendingReload.model, selectedModel) : selectedModel.providerID !== pendingReload.providerID)
          : type === "session.failed" || (Boolean(CHILD_CANCEL_EVENTS[type]) && type !== "session.execution.interrupted");
      if (drift) {
        await this.dropPersistedInterruptedRuns((item) => nonEmpty(item.childSessionID) === sessionID);
        if (this.ctx.storage) await this.persistReloadCancelledChildren();
        return;
      }
    }

    if (childRun) {
      if (type === "session.agent.selected" || (typeof data.agent === "string" && data.agent && data.agent !== childRun.agent)) {
        const nextAgent = type === "session.agent.selected" ? nonEmpty(data.agent) : String(data.agent);
        if (!nextAgent || nextAgent !== childRun.agent) await this.cancelRun(childRun, "AGENT_DRIFT", agentDriftMessage(childRun.agent, nextAgent));
      } else if (type === "session.execution.interrupted" && data.reason === "shutdown") {
        return;
      } else if (CHILD_CANCEL_EVENTS[type]) {
        const [code, msg, settle] = CHILD_CANCEL_EVENTS[type];
        if (settle) { childRun.childSettled = true; childRun.guardUnsettled = false; this.reloadCancelledChildren.delete(sessionID); }
        await this.cancelRun(childRun, code, msg);
      } else if (type === "session.model.selected") {
        const m = parseModelObject(data.model);
        if (!m || !isAllowedSubagentModel(m) || !isModelSame(childRun.model, m)) await this.cancelRun(childRun, "MODEL_DRIFT", modelDriftMessage(childRun.model, m));
      }
      return;
    }

    if (!this.mcpServer.capabilities.has(sessionID) && !this.parentRuns.has(sessionID)) return;
    if (type === "session.execution.interrupted" || type === "session.execution.failed") {
      if (type === "session.execution.interrupted" && data.reason === "shutdown") return;
      const inter = type === "session.execution.interrupted";
      await Promise.allSettled(this.activeParentRuns(sessionID).map((r) => this.cancelRun(r, inter ? "PARENT_INTERRUPTED" : "PARENT_FAILED", inter ? "Parent session was interrupted" : "Parent session failed")));
    } else {
      const selectedModelId = isPlainRecord(data.model)
        ? (typeof data.model.id === "string" ? data.model.id : typeof data.model.modelID === "string" ? data.model.modelID : undefined)
        : undefined;
      if (type === "session.deleted" || type === "session.archived" || type === "session.moved" || (type === "session.model.selected" && (!isPlainRecord(data.model) || data.model.providerID !== ACP_PROVIDER_ID || isOrchestratorModel(selectedModelId)))) {
        await this.revokeSession(sessionID);
      }
    }
  }

  getStatusInfo() {
    return {
      state: (this.disposed ? "disposed" : this.started ? "running" : "ready") as "ready" | "running" | "disposed",
      serverName: SUBAGENT_SERVER_NAME, activeRuns: this.runs.size, maxOutputBytes: SUBAGENT_MAX_OUTPUT_BYTES,
      modelResolution: "override > agent.model > OpenCode default (non-orchestrator)",
    };
  }

  private serializeInterruptedStorage<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.interruptedStorageChain.then(fn);
    this.interruptedStorageChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private dropPersistedInterruptedRuns(matches: (item: Record<string, unknown>) => boolean): Promise<void> {
    return this.serializeInterruptedStorage(async () => {
      for (const [childID, entry] of this.pendingReloadRuns.entries()) {
        if (!matches({ childSessionID: entry.sessionID, parentSessionID: entry.parentSessionID, agent: entry.agent, description: entry.description })) continue;
        this.bumpInterruptedEpoch(childID);
        this.pendingReloadRuns.delete(childID);
        this.reloadCancelledChildren.delete(childID);
      }
      if (!this.ctx.storage) return;
      for (const storageKey of [this.interruptedRunsStorageKey(), INTERRUPTED_SUBAGENT_RUNS_STORAGE_KEY]) {
        const rec = await this.readStoredInterruptedRuns(storageKey);
        if (rec.status !== "ok") continue;
        const remaining: unknown[] = [];
        for (const item of rec.runs) {
          if (!isPlainRecord(item) || !matches(item)) { remaining.push(item); continue; }
          this.bumpInterruptedEpoch(nonEmpty(item.childSessionID));
        }
        if (remaining.length === rec.runs.length) continue;
        this.persistedInterruptedRunsPayload = undefined;
        if (remaining.length === 0) await this.ctx.storage.remove(storageKey).catch(() => {});
        else await this.ctx.storage.set(storageKey, { savedAt: rec.savedAt, ...(rec.updatedAt !== undefined ? { updatedAt: rec.updatedAt } : {}), ...(rec.reason ? { reason: rec.reason } : {}), runs: remaining }).catch(() => {});
      }
    });
  }

  persistInterruptedRuns(options?: { readonly reason?: "reload" | "shutdown" }): Promise<void> {
    if (!this.ctx.storage) return Promise.resolve();
    return this.serializeInterruptedStorage(() => this.persistInterruptedRunsLocked(options));
  }

  private serializeBackgroundJobs(run: SubagentRun): Array<readonly [string, BackgroundJobEntry]> {
    const entries: Array<readonly [string, BackgroundJobEntry]> = [];
    const seen = new Set<string>();
    const add = (key: string, entry: BackgroundJobEntry) => { if (entries.length >= 20 || seen.has(key)) return; seen.add(key); entries.push([key, entry]); };
    for (const [k, e] of run.backgroundJobs) add(k, e);
    if (entries.length === 0) for (const [jobId, e] of run.activeJobs) add(e.kind === "shell" && e.shellID ? `shell:${e.shellID}` : `${e.kind}:${jobId}`, e);
    return entries;
  }

  private async persistInterruptedRunsLocked(options?: { readonly reason?: "reload" | "shutdown" }): Promise<void> {
    const storage = this.ctx.storage;
    if (!storage) return;
    const now = Date.now();
    const reason: "reload" | "shutdown" = options?.reason === "shutdown" || this.persistedInterruptedRunsReason === "shutdown" ? "shutdown" : "reload";
    const isPersistableRun = (r: SubagentRun): boolean =>
      this.runs.get(r.runID) === r
      && Boolean(r.childSessionID)
      && r.promptDispatched === true
      && !r.childSettled
      && !r.controller.signal.aborted
      && !r.succeeded
      && r.abortCode === undefined;
    const candidateRuns = [...this.runs.values()].filter(isPersistableRun);
    const storageKey = this.interruptedRunsStorageKey();
    const existingRec = await this.readStoredInterruptedRuns(storageKey);
    const existing = existingRec.status === "ok" ? existingRec : undefined;
    const activeRuns = candidateRuns.filter(isPersistableRun);
    const droppedChildIDs = new Set(candidateRuns.filter((r) => !isPersistableRun(r)).map((r) => r.childSessionID!));
    const mergedReason: "reload" | "shutdown" = reason === "shutdown" || existing?.reason === "shutdown" ? "shutdown" : "reload";
    const mergedByChild = new Map<string, Record<string, unknown>>();
    if (existing) {
      for (const item of existing.runs) {
        if (!isPlainRecord(item)) continue;
        const cid = nonEmpty(item.childSessionID);
        if (cid && !droppedChildIDs.has(cid)) mergedByChild.set(cid, item);
      }
    }
    const activeChildIDs = new Set(activeRuns.map((r) => r.childSessionID!));
    for (const r of activeRuns) {
      if (!shouldDetachWithoutInterrupt(r, reason)) this.reloadCancelledChildren.set(r.childSessionID!, now);
      const serializedBgJobs = r.awaitingBackground ? this.serializeBackgroundJobs(r) : undefined;
      const existingItem = existing ? mergedByChild.get(r.childSessionID!) : undefined;
      const existingSameRun = existingItem && nonEmpty(existingItem.runID) === r.runID ? existingItem : undefined;
      const savedAt = r.persistedSavedAt ?? (existingSameRun ? finiteNumber(existingSameRun.savedAt) : existing ? now : undefined);
      mergedByChild.set(r.childSessionID!, {
        runID: r.runID, parentSessionID: r.parentSessionID, childSessionID: r.childSessionID!,
        parentCwd: r.parentCwd, description: r.description, agent: r.agent, model: r.model, readOnly: r.readOnly,
        ...(savedAt !== undefined ? { savedAt } : {}),
        ...(r.promptHash ? { promptHash: r.promptHash } : {}),
        ...(r.awaitingBackground
          ? {
              awaitingBackground: true,
              backgroundJobs: serializedBgJobs,
              ...(typeof r.lastAssistantCount === "number" ? { priorAssistantCount: r.lastAssistantCount } : {}),
            }
          : {}),
      });
    }
    const mergedRuns = [...mergedByChild.values()].map((item) => {
      if (!existing || activeChildIDs.has(nonEmpty(item.childSessionID))) return item;
      return typeof item.savedAt === "number" && Number.isFinite(item.savedAt) ? item : { ...item, savedAt: existing.savedAt };
    });
    const payload = JSON.stringify(mergedRuns);
    if (mergedRuns.length === 0) {
      const hadPersistedRuns = Boolean(existing) || Boolean(this.persistedInterruptedRunsPayload && this.persistedInterruptedRunsPayload !== "[]");
      this.persistedInterruptedRunsReason = mergedReason;
      if (hadPersistedRuns) {
        this.persistedInterruptedRunsPayload = "[]";
        await storage.remove(storageKey).catch(() => {});
      } else {
        this.persistedInterruptedRunsPayload = payload;
      }
      return;
    }
    if (payload === this.persistedInterruptedRunsPayload && mergedReason === this.persistedInterruptedRunsReason) return;
    const allRestored = activeRuns.length > 0 && activeRuns.every((r) => r.persistedSavedAt !== undefined);
    const savedAt = existing ? Math.min(existing.savedAt, now) : allRestored ? Math.min(...activeRuns.map((r) => r.persistedSavedAt!)) : now;
    const updatedAt = existing && existing.savedAt < now ? now : undefined;
    this.persistedInterruptedRunsPayload = payload;
    this.persistedInterruptedRunsReason = mergedReason;
    await storage.set(storageKey, { savedAt, ...(updatedAt !== undefined ? { updatedAt } : {}), reason: mergedReason, runs: mergedRuns }).catch(() => {});
  }

  dispose(options?: { readonly reason?: "reload" | "shutdown" }): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true; this.started = false;
    this.mcpServer.capabilities.clear();
    this.disposePromise = (async () => {
      if (this.startPromise) await this.startPromise.catch(() => {});
      await this.persistInterruptedRuns(options);
      const reason: "reload" | "shutdown" = options?.reason === "shutdown" || this.persistedInterruptedRunsReason === "shutdown" ? "shutdown" : "reload";
      for (const r of this.runs.values()) {
        if (r.childSessionID && r.promptDispatched === true && !shouldDetachWithoutInterrupt(r, reason) && !r.childSettled && !this.settledChildren.has(r.childSessionID)) this.reloadCancelledChildren.set(r.childSessionID, Date.now());
      }
      const reloadPersistPending = this.reloadCancelledPersistPending > 0;
      const reloadPersist = this.persistReloadCancelledChildren();
      if (!reloadPersistPending) await reloadPersist;
      const jobs: Promise<unknown>[] = [];
      for (const r of this.runs.values()) {
        if (shouldDetachWithoutInterrupt(r, reason)) {
          r.childSettled = true;
          if (!r.abortCode) { r.abortCode = "DISPOSED"; r.abortMessage = "Subagent broker has been shut down"; }
          if (!r.controller.signal.aborted) r.controller.abort();
          if (r.completionPromise) jobs.push(this.withTimeout(r.completionPromise, 500).catch(() => {}));
          this.finishRun(r);
          continue;
        }
        jobs.push(this.cancelRun(r, "DISPOSED", "Subagent broker has been shut down", { removeIfUnsettled: r.promptDispatched !== true }));
      }
      await Promise.allSettled(jobs);
      await this.mcpServer.dispose();
      await this.disposeHooks();
      for (const m of [this.runs, this.parentRuns, this.childRuns, this.unsettledChildGuards, this.settledChildren, this.completedRuns, this.pendingReloadRuns, this.revocationEpochs, this.interruptedEpochs, this.agentCatalogCache, this.reconcileInFlight]) m.clear();
    })();
    return this.disposePromise;
  }

  async restoreInterruptedRuns(): Promise<void> {
    await this.scanInterruptedRunSources(async (storageKey, workspaceOnly) => {
      const rec = await this.readStoredInterruptedRuns(storageKey);
      if (rec.status !== "ok") {
        if (rec.status === "invalid") await this.ctx.storage?.remove(storageKey).catch(() => {});
        return;
      }
      const candidates = workspaceOnly ? rec.runs.filter((item) => this.runMatchesWorkspace(item)) : rec.runs.slice();
      if (candidates.length === 0) return;
      const droppedTokens = new Set<string>();
      let reloadSuppressionChanged = false;
      const itemToken = (item: unknown): string =>
        isPlainRecord(item) && nonEmpty(item.childSessionID) ? `id:${nonEmpty(item.childSessionID)}` : `raw:${JSON.stringify(item)}`;
      const dropItem = (item: unknown, options?: { readonly preserveReloadCancellation?: boolean }): void => {
        droppedTokens.add(itemToken(item));
        const droppedChildID = isPlainRecord(item) ? nonEmpty(item.childSessionID) : "";
        if (!droppedChildID) return;
        this.pendingReloadRuns.delete(droppedChildID);
        if (options?.preserveReloadCancellation !== true && this.reloadCancelledChildren.delete(droppedChildID)) reloadSuppressionChanged = true;
      };
      const flushDropped = async (): Promise<void> => {
        if ((droppedTokens.size === 0 && !reloadSuppressionChanged) || this.disposed || !this.ctx.storage) return;
        await this.serializeInterruptedStorage(async () => {
          if (this.disposed || !this.ctx.storage) return;
          if (reloadSuppressionChanged) {
            reloadSuppressionChanged = false;
            await this.persistReloadCancelledChildren();
          }
          if (droppedTokens.size === 0) return;
          const current = await this.readStoredInterruptedRuns(storageKey);
          if (current.status !== "ok") return;
          const remainingNow = current.runs.filter((entry) => !droppedTokens.has(itemToken(entry)));
          if (remainingNow.length === current.runs.length) return;
          this.persistedInterruptedRunsPayload = undefined;
          if (remainingNow.length === 0) await this.ctx.storage.remove(storageKey).catch(() => {});
          else await this.ctx.storage.set(storageKey, { savedAt: current.savedAt, ...(current.updatedAt !== undefined ? { updatedAt: current.updatedAt } : {}), ...(current.reason ? { reason: current.reason } : {}), runs: remainingNow }).catch(() => {});
        });
      };

      try {
        await this.start();
        const ttlMs = rec.reason === "shutdown" ? SHUTDOWN_RESUME_TTL_MS : RELOAD_RESUME_TTL_MS;
        const isShutdown = rec.reason === "shutdown";
        const seen = new Set<string>();
        type RestoreItem = {
          readonly itemSavedAt: number;
          readonly parentSessionID: string; readonly childSessionID: string; readonly parentCwd: string;
          readonly agent: string; readonly model: SubagentModel;
          readonly pendingEntry: any;
          readonly parentRevocationEpoch: number; readonly parentInterruptedEpoch: number; readonly childInterruptedEpoch: number;
        };
        type RestorePrefetch = {
          readonly parentResult: { readonly info: SessionInfo; readonly canonicalDir: string } | undefined;
          readonly child: SessionInfo | undefined;
          readonly canonicalChildDir: string;
        };
        const prepared = new Map<number, RestoreItem>();
        for (const [index, item] of candidates.entries()) {
          if (!isPlainRecord(item)) continue;
          const itemSavedAt = typeof item.savedAt === "number" && Number.isFinite(item.savedAt) ? item.savedAt : rec.savedAt;
          if (Date.now() - itemSavedAt > ttlMs) continue;
          const parentSessionID = nonEmpty(item.parentSessionID), childSessionID = nonEmpty(item.childSessionID), parentCwd = nonEmpty(item.parentCwd), agent = nonEmpty(item.agent), model = parseModelObject(item.model);
          if (!parentSessionID || !childSessionID || !parentCwd || !agent || !model || !isAllowedSubagentModel(model)) continue;
          prepared.set(index, {
            itemSavedAt, parentSessionID, childSessionID, parentCwd, agent, model,
            pendingEntry: this.pendingReloadRuns.get(childSessionID),
            parentRevocationEpoch: this.revocationEpoch(parentSessionID),
            parentInterruptedEpoch: this.interruptedEpoch(parentSessionID),
            childInterruptedEpoch: this.interruptedEpoch(childSessionID),
          });
        }
        const prefetched = new Map<number, RestorePrefetch>();
        await Promise.all([...prepared.entries()].map(async ([index, entry]) => {
          const [resolvedProv, parentInfo, child] = await Promise.all([
            this.resolveSessionProviderID ? this.resolveSessionProviderID(entry.parentSessionID).catch(() => undefined) : Promise.resolve(undefined),
            this.ctx.session.get({ sessionID: entry.parentSessionID }).catch(() => undefined),
            this.ctx.session.get({ sessionID: entry.childSessionID }).catch(() => undefined),
          ]);
          const parentResult = parentInfo
            ? await this.revalidateParent({ parentSessionID: entry.parentSessionID, parentCwd: entry.parentCwd }, { resolvedProviderID: resolvedProv, revokeOnFailure: false, prefetchedInfo: parentInfo }).catch(() => undefined)
            : undefined;
          const childDir = parentResult ? child?.location?.directory : undefined;
          const canonicalChildDir = typeof childDir === "string" && childDir.trim() ? await canonicalizePathAsync(childDir) : "";
          prefetched.set(index, { parentResult, child, canonicalChildDir });
        }));
        for (const [index, item] of candidates.entries()) {
          if (this.disposed) return;
          if (!isPlainRecord(item)) { dropItem(item); continue; }
          const entry = prepared.get(index);
          if (!entry) { dropItem(item); continue; }
          const { parentSessionID, childSessionID, parentCwd, agent, model, itemSavedAt } = entry;
          if (Date.now() - itemSavedAt > ttlMs || seen.has(childSessionID) || this.childRuns.has(childSessionID) || this.settledChildren.has(childSessionID)) { dropItem(item); continue; }
          const prefetch = prefetched.get(index);
          if (!prefetch) { dropItem(item); continue; }
          seen.add(childSessionID);

          const pendingEntry = entry.pendingEntry;
          const parentRevocationEpoch = entry.parentRevocationEpoch;
          const parentInterruptedEpoch = entry.parentInterruptedEpoch;
          const childInterruptedEpoch = entry.childInterruptedEpoch;
          const itemInvalidated = (options?: { readonly afterClaim?: boolean }): boolean =>
            this.disposed
            || this.settledChildren.has(childSessionID)
            || (!options?.afterClaim && this.childRuns.has(childSessionID))
            || this.revocationEpoch(parentSessionID) !== parentRevocationEpoch
            || this.interruptedEpoch(parentSessionID) !== parentInterruptedEpoch
            || this.interruptedEpoch(childSessionID) !== childInterruptedEpoch
            || (pendingEntry !== undefined && this.pendingReloadRuns.get(childSessionID) !== pendingEntry);

          if (itemInvalidated()) { if (this.disposed) return; dropItem(item); continue; }
          const parentResult = prefetch.parentResult;
          const parent = parentResult?.info;
          const child = prefetch.child;
          const canonicalChildDir = prefetch.canonicalChildDir;
          const childInWorkspace = parentResult !== undefined && canonicalChildDir !== "" && isPathInsideRoot(this.workspaceRoot, canonicalChildDir) && isPathInsideRoot(parentResult.canonicalDir, canonicalChildDir);
          const recordedAgent = nonEmpty(isPlainRecord(child?.metadata?.opencodeAgyClientSubagent) ? child.metadata.opencodeAgyClientSubagent.agent : undefined);
          if (itemInvalidated()) { if (this.disposed) return; dropItem(item); continue; }
          if (!parent || !child || !childInWorkspace || child.time?.archived || child.parentID !== parentSessionID || this.detectChildDrift({ agent, model }, child) || (recordedAgent !== "" && recordedAgent !== agent)) { dropItem(item); continue; }
          if (model.providerID.toLowerCase() === ACP_PROVIDER_ID && this.checkAgyModelBlocked?.(model.id)) { dropItem(item); continue; }

          if (!isChildSessionBusy(child)) await this.withTimeout(Promise.resolve(this.ctx.session.wait({ sessionID: childSessionID })), CHILD_SETTLE_MS).catch(() => {});
          if (itemInvalidated()) { if (this.disposed) return; dropItem(item); continue; }
          const awaitingBackground = item.awaitingBackground === true;
          const existingMessages = (await this.ctx.session.context({ sessionID: childSessionID }).catch(() => [])) as any[];
          if (itemInvalidated()) { if (this.disposed) return; dropItem(item); continue; }
          const assistantMessages = Array.isArray(existingMessages) ? existingMessages.filter((m) => m?.type === "assistant" && !isLocalStatusMessage(m)) : [];
          const priorCount = assistantMessages.length;
          const run = this.beginRun({ parentSessionID, parentAgent: nonEmpty(parent.agent) || "build", cwd: parentCwd }, nonEmpty(item.description) || "Resumed subagent task", { id: agent, model, readOnly: isReadOnlySubagent(item.readOnly, agent), description: "" }, { runID: nonEmpty(item.runID) || undefined, continueSessionID: childSessionID, childSessionID, detached: true, awaitingBackground: awaitingBackground && !isShutdown, promptHash: nonEmpty(item.promptHash) || undefined, persistedSavedAt: itemSavedAt });
          this.unsettledChildGuards.delete(childSessionID);
          run.promptDispatched = true;
          const latestChild = await this.ctx.session.get({ sessionID: childSessionID }).catch(() => child);
          if (itemInvalidated({ afterClaim: true }) || run.controller.signal.aborted || run.childSettled) { this.finishRun(run); if (this.disposed) return; dropItem(item); continue; }
          const priorPending = this.pendingReloadRuns.get(childSessionID);
          if (awaitingBackground && !isShutdown) {
            const restoredJobs: Array<readonly [string, BackgroundJobEntry]> = [];
            for (const pair of Array.isArray(item.backgroundJobs) ? item.backgroundJobs : []) {
              if (!Array.isArray(pair) || pair.length < 2) continue;
              const [k, rawEntry] = pair;
              if (typeof k !== "string" || !k.trim() || !isPlainRecord(rawEntry)) continue;
              const kind = nonEmpty(rawEntry.kind), label = nonEmpty(rawEntry.label), shellID = nonEmpty(rawEntry.shellID);
              if (kind && label) restoredJobs.push([k.trim(), { kind, label, ...(shellID ? { shellID } : {}) }]);
            }
            const savedPriorCount = typeof item.priorAssistantCount === "number" && Number.isFinite(item.priorAssistantCount) ? item.priorAssistantCount : undefined;
            const lastAssistant = assistantMessages.at(-1);
            const priorText = (Array.isArray(lastAssistant?.content) ? lastAssistant.content : []).filter((p: any) => p?.type === "text" && typeof p.text === "string" && p.text).map((p: any) => p.text).join("\n").trim();
            const priorLastText = priorText || "Resumed subagent finished without new text output.";
            const childBusy = isChildSessionBusy(latestChild);
            const childIdledAfterSave = typeof latestChild?.time?.idle === "number" && Number.isFinite(latestChild.time.idle) && latestChild.time.idle > itemSavedAt;
            if (restoredJobs.length > 0 && !childBusy && !childIdledAfterSave && (savedPriorCount === undefined || priorCount <= savedPriorCount)) {
              for (const [k, entry] of restoredJobs) run.backgroundJobs.set(k, entry);
              run.idleHasBackground = true;
              run.awaitingBackground = true;
              run.restoredAwaitingBackground = true;
              run.lastAssistantCount = priorCount;
            } else {
              run.awaitingBackground = false;
            }
            run.resumedFrom = isShutdown ? "restart" : "reload";
            run.resumedAnnounced = priorPending?.resumedAnnounced === true;
            dropItem(item);
            run.completionPromise = this.completeBackgroundRun(run, childSessionID, priorCount, priorLastText);
            await this.syncAdoptedChild(run, latestChild ?? child);
            continue;
          }
          if (isChildSessionBusy(latestChild)) {
            run.resumedFrom = isShutdown ? "restart" : "reload";
            run.resumedAnnounced = priorPending?.resumedAnnounced === true;
            dropItem(item);
            run.completionPromise = this.completeBackgroundRun(run, childSessionID, 0);
            await this.syncAdoptedChild(run, latestChild ?? child);
            continue;
          }
          if (typeof latestChild?.time?.idle === "number" && Number.isFinite(latestChild.time.idle) && latestChild.time.idle > itemSavedAt && latestChild?.outcome === "succeeded") {
            run.childSettled = true; this.finishRun(run); dropItem(item); continue;
          }
          const prevIdleAt = typeof latestChild?.time?.idle === "number" && Number.isFinite(latestChild.time.idle) ? latestChild.time.idle : undefined;
          const resumeBaseline = latestChild && (latestChild.outcome === "interrupted" || latestChild.outcome === "failed") ? { prevIdleAt, prevContextStamp: sessionContextStamp(latestChild) } : undefined;
          this.reloadCancelledChildren.set(childSessionID, Date.now());
          await this.persistReloadCancelledChildren();
          if (itemInvalidated({ afterClaim: true }) || run.controller.signal.aborted || run.childSettled) { this.finishRun(run); if (this.disposed) return; dropItem(item); continue; }
          const resumeText = awaitingBackground && isShutdown
            ? "[OpenCode server restarted; previous background jobs were terminated. Check current state, re-run any unfinished background work, and complete your subagent task.]"
            : "[OpenCode plugin reloaded; continue your subagent task from where you left off.]";
          try {
            await this.syncChildSession(latestChild ?? child, inheritedChildPermissions(await this.fetchCurrentParent(parentSessionID), run.readOnly));
            if (itemInvalidated({ afterClaim: true }) || run.controller.signal.aborted || run.childSettled) { this.finishRun(run); if (this.disposed) return; dropItem(item); continue; }
            if (typeof this.ctx.session.synthetic === "function") await this.ctx.session.synthetic({ sessionID: childSessionID, text: resumeText, description: "opencode-agy-client subagent reload resume", delivery: "queue", resume: true });
            else await this.ctx.session.prompt({ sessionID: childSessionID, text: resumeText, delivery: "steer" });
          }
          catch (error) {
            // Nothing reached the child when permission sync fails, so its reload cancellation notice stays suppressed.
            if (error instanceof SubagentFailure) { this.finishRun(run); dropItem(item, { preserveReloadCancellation: true }); continue; }
            this.reloadCancelledChildren.delete(childSessionID); this.finishRun(run); await this.persistReloadCancelledChildren(); dropItem(item); continue;
          }
          if (itemInvalidated({ afterClaim: true }) || run.controller.signal.aborted || run.childSettled) { this.finishRun(run); if (this.disposed) return; dropItem(item); continue; }
          dropItem(item, { preserveReloadCancellation: true });
          run.resumedFrom = isShutdown ? "restart" : "reload";
          run.resumedAnnounced = priorPending?.resumedAnnounced === true;
          run.completionPromise = this.completeBackgroundRun(run, childSessionID, priorCount, "", resumeBaseline);
        }
      } finally {
        await flushDropped();
      }
    });
  }

  private formatMcpErrorResult = (code: string, message: string, secret?: string) =>
    mcpTextResult(JSON.stringify({ error: { code, message: sanitizeText(message, secret ? [secret] : []) || "OpenCode subagent failed" } }, null, 2), true);

  private formatMcpSuccessResult = (text: string, summary?: { readonly childSessionID: string; readonly agent: string; readonly status: string }) =>
    mcpTextResult(summary?.childSessionID ? `${text}\n\n[subagent session: ${summary.childSessionID} | agent: ${summary.agent || "unknown"} | status: ${summary.status || "completed"}]` : text, false);

  private async handleMcpRpc(capability: Capability, message: any, abortSignal: AbortSignal): Promise<unknown> {
    return dispatchMcpRpc({
      serverName: SUBAGENT_SERVER_NAME, message,
      getInstructions: async () => {
        const { subagents, primary } = await this.discoverSubagentsForParent(capability.cwd, capability.parentAgent);
        return buildSubagentInstructions([...subagents.values()], { isCustomSubagentPolicy: primary?.hasExplicitSubagentPolicy });
      },
      listTools: async () => buildSubagentTools([...(await this.discoverSubagentsForParent(capability.cwd, capability.parentAgent)).subagents.values()]),
      callTool: async (toolName, rawArgs) => {
        if (toolName !== SUBAGENT_TOOL_NAME && toolName !== SUBAGENT_CANCEL_TOOL_NAME) throw new RpcError(-32602, `Unknown tool: ${sanitizeText(toolName)}. Accepted tools: run, cancel.`);
        if (this.disposed) return this.formatMcpErrorResult("DISPOSED", "Subagent broker has been shut down", capability.token);
        try {
          const validated = this.validateInput({ ...(readToolArguments(rawArgs) ?? {}), action: toolName });
          if (validated.action === "cancel") return this.formatMcpSuccessResult(await this.cancelSubagentRunsByRequest(capability, validated.sessionID));
          const { subagents, primary, chatModels } = await this.discoverSubagentsForParent(capability.cwd, capability.parentAgent);
          const target = await this.resolveSubagentTarget(validated, subagents, capability, chatModels);
          this.assertCapabilityActive(capability);
          const autoAllowed = Boolean(primary && evaluateExplicitPermission(primary.permissions, "subagent", target.id) === "allow");
          const promptHash = validated.sessionID ? undefined : hashSubagentPrompt(validated.prompt);
          if (!validated.sessionID) {
            await this.reconcileActiveRuns(capability.parentSessionID).catch(() => {});
            const dup = this.findDuplicateActiveRun(capability.parentSessionID, target.id, validated.description, promptHash);
            if (dup) throw this.duplicateActiveRunFailure(dup);
          }
          const run = this.beginRun(capability, validated.description, target, { continueSessionID: validated.sessionID, autoAllowedByParentAgent: autoAllowed, promptHash, duplicateChecked: !validated.sessionID });
          const onDisconnect = () => { if (!run.detached && !run.succeeded && !run.childSettled) void this.cancelRun(run, "SHIM_DISCONNECTED", "Subagent client disconnected").catch(() => {}); };
          abortSignal.addEventListener("abort", onDisconnect, { once: true });
          if (abortSignal.aborted) onDisconnect();
          let launched = false;
          try {
            const started = await this.startChildPrompt(run, validated.prompt, target.verifiedChild);
            run.detached = launched = true;
            run.completionPromise = this.completeBackgroundRun(run, started.childSessionID, started.priorAssistantCount);
            return this.formatMcpSuccessResult(
              `The subagent (${run.agent}) is working in the background (sessionID: ${started.childSessionID}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.\nDO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.\nWork on non-overlapping tasks, or briefly tell the user what you launched and end your response.\nTo send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.\nIf a <background-result> arrives with state="running", background work inside the subagent is still active; wait for state="completed" or call cancel with this sessionID.`,
              { childSessionID: started.childSessionID, agent: run.agent, status: "running" },
            );
          } finally { abortSignal.removeEventListener("abort", onDisconnect); if (!launched) this.finishRun(run); }
        } catch (error) {
          return this.formatMcpErrorResult(error instanceof SubagentFailure ? error.code : "SUBAGENT_FAILED", errorText(error), capability.token);
        }
      },
    });
  }

  private validateInput(raw: unknown): ValidatedSubagentInput {
    if (!isPlainRecord(raw)) throw new TypeError("Subagent input must be an object");
    for (const key of Object.keys(raw)) {
      if (/^(?:modelID|modelId|provider|providerID|providerId|session|cwd|workspace|antigravity|agy)$/i.test(key)) throw new TypeError(`Subagent input field "${key}" is not allowed (provider, session, workspace, and antigravity overrides are blocked)`);
      if (!SUBAGENT_INPUT_ALLOWED_KEYS.has(key)) throw new TypeError(`unknown subagent field: ${key}`);
    }
    const action = raw.action ?? "run";
    if (action !== "run" && action !== "cancel") throw new TypeError("action must be run or cancel");
    const reqStr = (k: string) => { const v = raw[k]; if (typeof v !== "string" || !v.trim()) throw new TypeError(`${k} must be a non-empty string`); return v; };
    const isBlankOptional = (v: unknown) => typeof v === "string" && !v.trim();
    const parseSessionID = (v: unknown): string | undefined => (v === undefined ? undefined : (typeof v === "string" && SESSION_ID_PATTERN.test(v.trim()) ? v.trim() : (() => { throw new TypeError("sessionID must be a valid OpenCode session ID"); })()));
    if (action === "cancel") {
      const sessionID = parseSessionID(raw.sessionID);
      if (!sessionID) throw new TypeError("sessionID is required to cancel a subagent");
      return { action, sessionID };
    }
    const sessionID = isBlankOptional(raw.sessionID) ? undefined : parseSessionID(raw.sessionID);
    const description = reqStr("description").trim();
    if (Array.from(description).length > 200) throw new RangeError("description must be at most 200 characters");
    const prompt = reqStr("prompt");
    if (Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) throw new RangeError(`prompt must be at most ${MAX_PROMPT_BYTES} UTF-8 bytes`);
    let agent: string | undefined;
    if (raw.agent !== undefined && !isBlankOptional(raw.agent)) {
      if (typeof raw.agent !== "string") throw new TypeError("agent must be a string");
      agent = raw.agent.trim().replace(/^@/, "");
      if (!agent || agent.length > 64 || !AGENT_ID_PATTERN.test(agent)) throw new TypeError("agent must be a valid OpenCode subagent name (1-64 characters: letters, digits, '.', '_', or '-')");
    }
    return { action: "run", description, prompt, agent, model: raw.model === undefined || isBlankOptional(raw.model) ? undefined : parseSubagentModel(reqStr("model")), sessionID };
  }

  private beginRun(cap: Pick<Capability, "parentSessionID" | "parentAgent" | "cwd">, description: string, target: ResolvedSubagentTarget, options?: { readonly runID?: string; readonly continueSessionID?: string; readonly childSessionID?: string; readonly autoAllowedByParentAgent?: boolean; readonly detached?: boolean; readonly awaitingBackground?: boolean; readonly promptHash?: string; readonly persistedSavedAt?: number; readonly duplicateChecked?: boolean }): SubagentRun {
    if (this.disposed) throw new SubagentFailure("DISPOSED", "Subagent broker has been shut down");
    if (!options?.duplicateChecked && !options?.continueSessionID && !options?.childSessionID) {
      const dup = this.findDuplicateActiveRun(cap.parentSessionID, target.id, description, options?.promptHash);
      if (dup) throw this.duplicateActiveRunFailure(dup);
    }
    const claimed = options?.childSessionID ?? options?.continueSessionID;
    if (claimed && this.childRuns.has(claimed)) throw new SubagentFailure("BUSY", `OpenCode subagent child session "${claimed}" already has an active run. Wait for it to finish or cancel it before continuing.`);
    if (!options?.detached) {
      const reuseId = options?.continueSessionID ?? options?.childSessionID;
      if (reuseId && this.reloadCancelledChildren.delete(reuseId)) void this.persistReloadCancelledChildren();
    }
    const run: SubagentRun = {
      runID: options?.runID || crypto.randomUUID(), parentSessionID: cap.parentSessionID, parentAgent: cap.parentAgent, parentCwd: cap.cwd,
      description, agent: target.id, model: target.model, readOnly: target.readOnly, ...(options?.promptHash ? { promptHash: options.promptHash } : {}),
      ...(options?.persistedSavedAt !== undefined ? { persistedSavedAt: options.persistedSavedAt } : {}),
      autoAllowedByParentAgent: options?.autoAllowedByParentAgent ?? false,
      continueSessionID: options?.continueSessionID, controller: new AbortController(), ...(options?.childSessionID ? { childSessionID: options.childSessionID } : {}),
      backgroundJobs: new Map(), activeJobs: new Map(), persistentShellIds: new Set(),
      awaitingBackground: options?.awaitingBackground ?? false,
      detached: options?.detached ?? false, succeeded: false, childSettled: false,
    };
    if (claimed) this.childRuns.set(claimed, run);
    this.runs.set(run.runID, run);
    const parentSet = this.parentRuns.get(cap.parentSessionID) ?? new Set<string>();
    this.parentRuns.set(cap.parentSessionID, parentSet);
    parentSet.add(run.runID);
    return run;
  }

  private async verifyOwnedChildSession(parentSessionID: string, childSessionID: string, expectedRun?: Pick<SubagentRun, "parentCwd">): Promise<SessionInfo> {
    const child = await this.ctx.session.get({ sessionID: childSessionID }).catch(() => undefined);
    if (!child || child.id !== childSessionID) throw new SubagentFailure("INVALID_INPUT", `OpenCode subagent child session "${childSessionID}" was not found. Start a fresh subagent session.`);
    if (child.time?.archived) throw new SubagentFailure("INVALID_INPUT", `OpenCode subagent child session "${childSessionID}" is archived. Start a fresh subagent session.`);
    const dir = child.location?.directory;
    if (typeof dir === "string" && dir.trim()) {
      const canonical = await canonicalizeWorkspaceDirCached(dir);
      if (!isPathInsideRoot(this.workspaceRoot, canonical) || (expectedRun && !isPathInsideRoot(expectedRun.parentCwd, canonical))) {
        throw new SubagentFailure("INVALID_INPUT", `OpenCode subagent child session "${childSessionID}" is outside the workspace`);
      }
    }
    const meta = isPlainRecord(child.metadata?.opencodeAgyClientSubagent) ? child.metadata.opencodeAgyClientSubagent : undefined;
    if (child.parentID !== parentSessionID || meta?.parentSessionID !== parentSessionID) throw new SubagentFailure("WRONG_PARENT", `Session "${childSessionID}" is not an OpenCode subagent child of this parent session`);
    const active = this.childRuns.get(child.id);
    if (active && active !== expectedRun) {
      if (active.childSettled && active.completionPromise) await Promise.race([active.completionPromise, delay(2_000)]);
      const still = this.childRuns.get(child.id);
      if (still && still !== expectedRun) throw new SubagentFailure("BUSY", `OpenCode subagent child session "${child.id}" already has an active run. Wait for it to finish or cancel it before continuing.`);
    }
    return child;
  }

  private async startChildPrompt(run: SubagentRun, prompt: string, verifiedChild?: SessionInfo): Promise<{ readonly childSessionID: string; readonly priorAssistantCount: number }> {
    try {
      this.throwIfAborted(run);
      const initialParent = await this.revalidateParent(run, { parentCwdCanonical: true });
      if (!isAllowedSubagentModel(run.model)) throw new SubagentFailure("MODEL_INVALID", "Subagent model must not use an Antigravity Orchestrator model. Choose a standard chat model from tools.opencode.models.");
      const blocked = run.model.providerID.toLowerCase() === ACP_PROVIDER_ID ? this.checkAgyModelBlocked?.(run.model.id) : undefined;
      if (blocked) throw new SubagentFailure("MODEL_BLOCKED", blocked);
      // `deny` rules written for the former permission name stay effective; wildcard actions do not count.
      const { primary, failed } = await this.discoverSubagentsForParent(run.parentCwd, run.parentAgent);
      if (failed) throw new SubagentFailure("APPROVAL_DENIED", "Unable to verify subagent permissions");
      const sessionRules = Array.isArray(initialParent.info.permissions) ? initialParent.info.permissions : undefined;
      if (
        evaluateExplicitPermission(primary?.permissions, LEGACY_SUBAGENT_PERMISSION_ACTION, run.agent) === "deny" ||
        evaluateExplicitPermission(sessionRules, LEGACY_SUBAGENT_PERMISSION_ACTION, run.agent) === "deny"
      ) throw new SubagentFailure("APPROVAL_DENIED", `Permission denied: ${LEGACY_SUBAGENT_PERMISSION_ACTION}`);
      const waitedForPermission = await this.requestApproval(run);
      const { info: parent } = waitedForPermission ? await this.revalidateParent(run, { parentCwdCanonical: true }) : initialParent;
      this.throwIfAborted(run);

      const nextTitle = Array.from(run.description).slice(0, 120).join("");
      const nextSubagentMeta = { runID: run.runID, parentSessionID: run.parentSessionID, agent: run.agent, model: formatModel(run.model), description: run.description, readOnly: run.readOnly, ...(run.promptHash ? { promptHash: run.promptHash } : {}) };
      const childPermissions = inheritedChildPermissions(parent, run.readOnly);
      let child: SessionInfo, priorAssistantCount = 0;
      if (run.continueSessionID) {
        child = verifiedChild?.id === run.continueSessionID ? verifiedChild : await this.verifyOwnedChildSession(run.parentSessionID, run.continueSessionID, run);
        priorAssistantCount = scanLatestAssistant((await this.ctx.session.context({ sessionID: child.id }).catch(() => [])) as any[], 0).assistantCount;
      } else {
        child = await this.ctx.session.create({
          parentID: run.parentSessionID, title: nextTitle, agent: run.agent, model: run.model, permissions: childPermissions,
          metadata: { ...(isPlainRecord(parent.metadata) ? parent.metadata : {}), opencodeAgyClientSubagent: nextSubagentMeta },
        });
        if (this.disposed || run.abortCode === "DISPOSED") {
          if (child?.id) await this.withTimeout(Promise.resolve(this.ctx.session.remove({ sessionID: child.id })), CHILD_SETTLE_MS).catch(() => {});
          throw new SubagentFailure("DISPOSED", "Subagent broker has been shut down");
        }
        if (!child?.id || child.parentID !== run.parentSessionID) throw new SubagentFailure("CHILD_FAILED", "OpenCode did not return a linked child session");
      }
      run.childSessionID = child.id;
      this.unsettledChildGuards.delete(child.id);
      this.childRuns.set(child.id, run);
      this.checkChildModel(run, child);
      this.throwIfAborted(run);
      if (run.continueSessionID) {
        await this.syncChildSession(child, childPermissions, { title: nextTitle, metadata: { ...(isPlainRecord(child.metadata) ? child.metadata : {}), opencodeAgyClientSubagent: nextSubagentMeta } }).catch((error) => { run.preserveUnsettled = true; throw error; });
        this.throwIfAborted(run);
      }
      await this.waitWithAbort(Promise.resolve(this.ctx.session.prompt({ sessionID: child.id, text: prompt, delivery: "steer" })), run);
      run.promptDispatched = true;
      return { childSessionID: child.id, priorAssistantCount };
    } catch (error) {
      if (run.childSessionID && !run.childSettled) await this.settleChild(run).catch(() => {});
      throw error;
    }
  }

  /**
   * Replaces the child's session permissions, plus optional title and metadata, in one update.
   * Throws `SubagentFailure` when changed permissions could not be applied; failures that only affect title or metadata are ignored.
   */
  private async syncChildSession(child: SessionInfo, permissions: any[], details?: { readonly title: string; readonly metadata: Record<string, any> }): Promise<void> {
    const inSync = Array.isArray(child.permissions) && isDeepStrictEqual(child.permissions, permissions);
    if (inSync && !details) return;
    if (typeof this.ctx.session.update === "function") {
      const updated = await this.withTimeout(
        Promise.resolve().then(() => this.ctx.session.update({ sessionID: child.id, ...details, permissions })).then(() => true),
        CHILD_SETTLE_MS,
      ).catch(() => false);
      if (updated) return;
    }
    if (!inSync) throw new SubagentFailure("CHILD_FAILED", "Could not synchronize parent permissions before continuing the subagent");
  }

  /** Reads the parent session now, so rules added since an earlier snapshot apply. Throws `SubagentFailure` when it cannot be read. */
  private async fetchCurrentParent(parentSessionID: string): Promise<SessionInfo> {
    const parent = await this.withTimeout(Promise.resolve().then(() => this.ctx.session.get({ sessionID: parentSessionID })), CHILD_SETTLE_MS).catch(() => undefined);
    if (!parent || parent.id !== parentSessionID) throw new SubagentFailure("INVALID_PARENT", "Could not read parent permissions before resuming the subagent");
    return parent;
  }

  /**
   * Applies the parent's rules to a child whose session was already active when this broker adopted it.
   * Fails closed without throwing: if the rules cannot be applied, the child is stopped and its cancellation notice stays suppressed.
   */
  private async syncAdoptedChild(run: SubagentRun, child: SessionInfo, currentParent?: SessionInfo): Promise<void> {
    try {
      const parent = currentParent ?? await this.fetchCurrentParent(run.parentSessionID);
      // Listed sessions may omit permissions; treating them as empty could skip a needed update.
      const current = Array.isArray(child.permissions) ? child : await this.ctx.session.get({ sessionID: child.id }).catch(() => undefined) ?? child;
      await this.syncChildSession(current, inheritedChildPermissions(parent, run.readOnly));
    } catch (error) {
      if (this.disposed || run.controller.signal.aborted || run.succeeded || run.childSettled) return;
      this.reloadCancelledChildren.set(child.id, Date.now());
      await this.cancelRun(run, error instanceof SubagentFailure ? error.code : "CHILD_FAILED", errorText(error));
      await this.persistReloadCancelledChildren();
    }
  }

  private lookupAllowedTarget(agentName: string, subagents: ReadonlyMap<string, SubagentTarget>): SubagentTarget {
    const target = subagents.get(agentName);
    if (!target) throw new SubagentFailure("AGENT_NOT_ALLOWED", `Subagent agent "${agentName}" is not an allowed subagent (available: ${[...subagents.keys()].sort().join(", ") || "none"}). Retry with one of the available agents, or start a fresh subagent session if "${agentName}" was renamed.`);
    return target;
  }

  private assertExplicitChatModel(model: SubagentModel, chatModels: readonly ChatModelInfo[] | undefined): void {
    if (!chatModels) return;
    const matched = chatModels.find((entry) => entry.providerID === model.providerID && entry.id === model.id);
    if (!matched) {
      throw new SubagentFailure("MODEL_INVALID", `Subagent model "${formatModel(model)}" is not an available chat model. Look up exact chat model IDs with tools.opencode.models and retry with a listed "provider/model" (excluding Antigravity Orchestrator models).`);
    }
    if (model.variant && matched.variants.length > 0 && !matched.variants.includes(model.variant)) {
      throw new SubagentFailure("MODEL_INVALID", `Subagent model variant "${model.variant}" is not available for "${matched.providerID}/${matched.id}" (available variants: ${matched.variants.join(", ")}). Look up exact chat model IDs and variants with tools.opencode.models and retry.`);
    }
  }

  private async resolveSubagentTarget(validated: Extract<ValidatedSubagentInput, { readonly action: "run" }>, subagents: ReadonlyMap<string, SubagentTarget>, capability: Capability, chatModels?: readonly ChatModelInfo[]): Promise<ResolvedSubagentTarget> {
    if (!validated.sessionID) {
      const def = subagents.has("explore") ? "explore" : subagents.has("general") ? "general" : [...subagents.keys()].sort((a, b) => a.localeCompare(b))[0] ?? "explore";
      const base = this.lookupAllowedTarget(validated.agent ?? def, subagents), model = validated.model ?? base.model;
      if (!model) throw new SubagentFailure("MODEL_REQUIRED", `Subagent "${base.id}" has no configured model and OpenCode has no eligible default model. Pass model as "provider/model" or "provider/model#variant" (look up available models via tools.opencode.models), or configure a model on "${base.id}" in OpenCode.`);
      if (!isAllowedSubagentModel(model)) throw new SubagentFailure("MODEL_INVALID", "Subagent model must not use an Antigravity Orchestrator model. Choose a standard chat model from tools.opencode.models.");
      if (validated.model) this.assertExplicitChatModel(validated.model, chatModels);
      return { ...base, model };
    }
    const child = await this.verifyOwnedChildSession(capability.parentSessionID, validated.sessionID, { parentCwd: capability.cwd });
    const subMeta = isPlainRecord(child.metadata?.opencodeAgyClientSubagent) ? child.metadata.opencodeAgyClientSubagent : undefined;
    const recordedAgent = nonEmpty(subMeta?.agent), liveAgent = nonEmpty(child.agent);
    if (recordedAgent && liveAgent && recordedAgent !== liveAgent) throw new SubagentFailure("AGENT_DRIFT", agentDriftMessage(recordedAgent, liveAgent));
    const childAgent = liveAgent || recordedAgent;
    if (!childAgent) throw new SubagentFailure("INVALID_INPUT", "OpenCode subagent child session has no agent");
    if (validated.agent && validated.agent !== childAgent) throw new SubagentFailure("AGENT_NOT_ALLOWED", `Requested agent "${validated.agent}" does not match existing subagent session agent "${childAgent}". Retry with agent "${childAgent}", or start a fresh subagent session after an agent rename.`);
    const target = this.lookupAllowedTarget(childAgent, subagents);
    const expectedModel = typeof subMeta?.model === "string" ? parseSubagentModel(subMeta.model) : target.model;
    if (!expectedModel) throw new SubagentFailure("MODEL_REQUIRED", `OpenCode subagent child session "${validated.sessionID}" has no recorded model and "${childAgent}" has no default model.`);
    if (!isAllowedSubagentModel(expectedModel)) throw new SubagentFailure("MODEL_INVALID", "Subagent model must not use an Antigravity Orchestrator model. Choose a standard chat model from tools.opencode.models.");
    if (validated.model && !isModelSame(expectedModel, validated.model)) throw new SubagentFailure("MODEL_INVALID", `Requested model "${formatModel(validated.model)}" does not match existing subagent session model "${formatModel(expectedModel)}". Retry with "${formatModel(expectedModel)}" or start a fresh subagent session.`);
    const liveModel = child.model !== undefined ? parseModelObject(child.model) : undefined;
    if ((child.model !== undefined && !liveModel) || (liveModel && (!isAllowedSubagentModel(liveModel) || !isModelSame(expectedModel, liveModel)))) {
      throw new SubagentFailure("MODEL_DRIFT", modelDriftMessage(expectedModel, liveModel));
    }
    return { ...target, model: expectedModel, verifiedChild: child };
  }

  private async completeBackgroundRun(
    run: SubagentRun,
    childSessionID: string,
    priorAssistantCount: number,
    initialLastText = "",
    resumeBaseline?: { readonly prevIdleAt?: number; readonly prevContextStamp: string },
  ): Promise<void> {
    let status: "completed" | "failed" | "cancelled" = "failed";
    let failureReason: string | undefined;
    try {
      const text = await this.waitForChild(run, childSessionID, priorAssistantCount, initialLastText, resumeBaseline);
      if (!hasVisibleText(text, 1_000_000)) throw new SubagentFailure("EMPTY_RESPONSE", "OpenCode subagent child returned no text");
      this.throwIfAborted(run);
      run.childSettled = run.succeeded = true;
      status = "completed";
    } catch (error) {
      if (run.childSessionID && !run.childSettled && !(run.abortCode === "DISPOSED" && run.awaitingBackground)) {
        await this.settleChild(run, { removeIfUnsettled: run.abortCode !== "DISPOSED" }).catch(() => {});
      }
      const code = run.abortCode ?? (error instanceof SubagentFailure ? error.code : "SUBAGENT_FAILED");
      if (["CANCELLED", "PARENT_INTERRUPTED", "CHILD_INTERRUPTED", "REVOKED", "DISPOSED", "CHILD_DELETED", "CHILD_FORKED", "CHILD_MOVED", "CHILD_ARCHIVED", "CHILD_REVERTED"].includes(code)) status = "cancelled";
      else failureReason = sanitizeText(errorText(error)) || undefined;
    } finally {
      if (run.childSessionID) {
        this.pruneMapByAge(this.completedRuns, COMPLETED_RUN_TTL_MS, (rec) => rec.finishedAt);
        this.completedRuns.set(run.childSessionID, {
          parentSessionID: run.parentSessionID,
          status,
          ...(status === "failed" && failureReason ? { error: failureReason } : {}),
          finishedAt: Date.now(),
        });
      }
      this.finishRun(run);
    }
  }

  private async cancelSubagentRunsByRequest(capability: Capability, sessionID: string): Promise<string> {
    const run = this.childRuns.get(sessionID);
    if (!run) {
      const pending = this.pendingReloadRuns.get(sessionID);
      if (pending) {
        if (pending.parentSessionID !== capability.parentSessionID) throw new SubagentFailure("INVALID_INPUT", `Child session "${sessionID}" does not belong to this parent session`);
        this.pendingReloadRuns.delete(sessionID);
        this.reloadCancelledChildren.delete(sessionID);
        this.markSettledChild(sessionID);
        await this.dropPersistedInterruptedRuns((item) => nonEmpty(item.childSessionID) === sessionID);
        if (this.ctx.storage) await this.persistReloadCancelledChildren();
        try { await this.withTimeout(Promise.resolve().then(() => this.ctx.session.interrupt({ sessionID })), CHILD_INTERRUPT_MS); } catch {}
        return `Cancelled OpenCode subagent child session "${sessionID}" (${pending.agent}).`;
      }
      this.pruneMapByAge(this.completedRuns, COMPLETED_RUN_TTL_MS, (rec) => rec.finishedAt);
      const done = this.completedRuns.get(sessionID);
      return done?.parentSessionID === capability.parentSessionID
        ? `OpenCode subagent child session "${sessionID}" already finished with status "${done.status}"${done.error ? `: ${done.error}` : ""}.`
        : `No active subagent found for child session "${sessionID}" (unknown, expired, already finished, or belongs to another session).`;
    }
    if (run.parentSessionID !== capability.parentSessionID) throw new SubagentFailure("INVALID_INPUT", `Child session "${sessionID}" does not belong to this parent session`);
    const hadBackgroundWork = run.awaitingBackground || run.backgroundJobs.size > 0 || run.activeJobs.size > 0;
    await this.cancelRun(run, "CANCELLED", "OpenCode subagent cancelled by request");
    if (run.succeeded) return `OpenCode subagent child session "${sessionID}" already finished with status "completed".`;
    this.markSettledChild(sessionID);
    return hadBackgroundWork
      ? `Cancelled OpenCode subagent child session "${sessionID}" (${run.agent}). If a detached background shell job was already running in that child session, verify it has exited if needed.`
      : `Cancelled OpenCode subagent child session "${sessionID}" (${run.agent}).`;
  }

  private async revalidateParent(
    ref: { readonly parentSessionID: string; readonly parentCwd: string },
    options?: { readonly resolvedProviderID?: string; readonly activeModelID?: string; readonly revokeOnFailure?: boolean; readonly parentCwdCanonical?: boolean; readonly prefetchedInfo?: SessionInfo | null },
  ): Promise<{ readonly info: SessionInfo; readonly canonicalDir: string }> {
    try {
      const info = options?.prefetchedInfo !== undefined ? options.prefetchedInfo : await this.ctx.session.get({ sessionID: ref.parentSessionID }).catch(() => undefined);
      if (!info || info.id !== ref.parentSessionID) throw new SubagentFailure("INVALID_PARENT", "Parent session was not found");
      if (info.parentID || (isPlainRecord(info.metadata) && Object.prototype.hasOwnProperty.call(info.metadata, "opencodeAgyClientSubagent"))) {
        throw new SubagentFailure("DEPTH_LIMIT", info.parentID ? "OpenCode subagents can only start from a root session" : "OpenCode subagents cannot start from inside another subagent session");
      }
      if (info.time?.archived) throw new SubagentFailure("INVALID_PARENT", "Parent session is archived");
      const model = info.model ?? (info as any)?.data?.model;
      const activeCapModelID = nonEmpty(this.mcpServer.capabilities.get(ref.parentSessionID)?.activeTurnModelID);
      let providerID = options?.resolvedProviderID ?? model?.providerID;
      if (providerID === undefined) {
        providerID = activeCapModelID
          ? ACP_PROVIDER_ID
          : this.resolveSessionProviderID ? await this.resolveSessionProviderID(ref.parentSessionID).catch(() => undefined) : undefined;
      }
      if (providerID !== ACP_PROVIDER_ID) throw new SubagentFailure("PROVIDER_MISMATCH", `Parent session must use the ${ACP_PROVIDER_ID} provider.`);
      if (isOrchestratorModel(options?.activeModelID ?? model?.id ?? model?.modelID ?? activeCapModelID)) throw new SubagentFailure("MODEL_UNSUPPORTED", "OpenCode subagents are disabled for Antigravity Orchestrator models. Switch to a non-Orchestrator model.");
      const dir = info.location?.directory;
      const [canonicalDir, canonicalParentCwd] = await Promise.all([
        typeof dir === "string" ? canonicalizeWorkspaceDirCached(dir) : Promise.resolve(""),
        options?.parentCwdCanonical ? Promise.resolve(ref.parentCwd) : canonicalizeWorkspaceDirCached(ref.parentCwd),
      ]);
      if (!canonicalDir || !isPathInsideRoot(this.workspaceRoot, canonicalDir)) throw new SubagentFailure("WORKSPACE_MISMATCH", "Parent session is outside this plugin workspace");
      if (!isPathInsideRoot(canonicalDir, canonicalParentCwd)) throw new SubagentFailure("WORKSPACE_MISMATCH", "OpenCode subagent directory is outside the parent session directory");
      return { info, canonicalDir };
    } catch (err) {
      if (options?.revokeOnFailure !== false) await this.revokeSession(ref.parentSessionID).catch(() => {});
      throw err;
    }
  }

  private async rejectPendingPermissions(sessionID: string, message: string, runID?: string, timeoutMs?: number): Promise<void> {
    try {
      const req = Promise.resolve(this.ctx.permission.list({ sessionID }));
      const pending = timeoutMs ? await this.withTimeout(req, timeoutMs) : await req;
      const matches = (Array.isArray(pending) ? pending : []).filter((p: any) => p?.id && (!runID || (p.action === SUBAGENT_PERMISSION_ACTION && p.metadata?.runID === runID)));
      await Promise.all(matches.map((p: any) => this.ctx.permission.reply({ sessionID, requestID: p.id, decision: "reject", message }).catch(() => {})));
    } catch {}
  }

  private async requestApproval(run: SubagentRun): Promise<boolean> {
    this.throwIfAborted(run);
    run.askedUserForApproval = false;
    const approval = Promise.resolve().then(() =>
      this.ctx.permission.assert({ sessionID: run.parentSessionID, agent: run.parentAgent, action: SUBAGENT_PERMISSION_ACTION, resources: [run.agent], save: [run.agent], metadata: { runID: run.runID, description: run.description, agent: run.agent, model: formatModel(run.model), cwd: run.parentCwd } }),
    );
    try { await this.waitWithAbort(approval, run); } catch (error) {
      if (run.abortCode) await this.rejectPendingPermissions(run.parentSessionID, "OpenCode subagent approval window ended", run.runID);
      if (error instanceof SubagentFailure) throw error;
      throw new SubagentFailure("APPROVAL_DENIED", sanitizeText(errorText(error)) || "OpenCode subagent approval was denied");
    }
    if (run.abortCode || run.controller.signal.aborted) {
      await this.rejectPendingPermissions(run.parentSessionID, "OpenCode subagent approval window ended", run.runID);
      throw this.abortFailure(run);
    }
    return !run.autoAllowedByParentAgent || Boolean(run.askedUserForApproval);
  }

  private async waitForChild(
    run: SubagentRun,
    childSessionID: string,
    priorAssistantCount = 0,
    initialLastText = "",
    resumeBaseline?: { readonly prevIdleAt?: number; readonly prevContextStamp: string },
  ): Promise<string> {
    let lastText = initialLastText;
    let turnPriorCount = priorAssistantCount;
    let waitingForResumeStart = Boolean(resumeBaseline);
    const resumeDeadline = waitingForResumeStart ? Date.now() + RESUME_START_GRACE_MS : 0;
    for (;;) {
      this.throwIfAborted(run);
      if (run.awaitingBackground && this.hasRunningBackgroundWork(run)) {
        const reconcileRestored = run.restoredAwaitingBackground === true;
        let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        let checking = false;
        try {
          await this.waitWithAbort(
            new Promise<void>((resolve) => {
              if (!this.hasRunningBackgroundWork(run)) { resolve(); return; }
              run.wakeBackgroundWait = resolve;
              if (reconcileRestored) {
                const reconcileDeadline = Date.now() + BACKGROUND_RECONCILE_DEADLINE_MS;
                let reconcileDelay = BACKGROUND_RECONCILE_INTERVAL_MS;
                const scheduleReconcile = () => {
                  if (settled || run.controller.signal.aborted) return;
                  const remaining = reconcileDeadline - Date.now();
                  if (remaining <= 0) return;
                  reconcileTimer = setTimeout(() => {
                    reconcileTimer = undefined;
                    if (checking || settled || run.controller.signal.aborted) return;
                    checking = true;
                    void (async () => {
                      try {
                        const info = await this.ctx.session.get({ sessionID: childSessionID }).catch(() => undefined);
                        if (settled || run.controller.signal.aborted) return;
                        const idleAfterSave = typeof info?.time?.idle === "number" && Number.isFinite(info.time.idle) && run.persistedSavedAt !== undefined && info.time.idle > run.persistedSavedAt;
                        let shouldWake = !info || Boolean(info.time?.archived) || isChildSessionBusy(info) || idleAfterSave;
                        if (!shouldWake) {
                          const messages = await this.ctx.session.context({ sessionID: childSessionID }).catch(() => undefined);
                          if (settled || run.controller.signal.aborted) return;
                          const assistantCount = Array.isArray(messages) ? messages.filter((m: any) => m?.type === "assistant" && !isLocalStatusMessage(m)).length : 0;
                          if (assistantCount > (run.lastAssistantCount ?? turnPriorCount)) shouldWake = true;
                        }
                        if (shouldWake) {
                          run.backgroundJobs.clear();
                          run.idleHasBackground = false;
                          run.wakeBackgroundWait = undefined;
                          settled = true;
                          resolve();
                          return;
                        }
                        reconcileDelay = Math.min(reconcileDelay * 2, BACKGROUND_RECONCILE_MAX_INTERVAL_MS);
                      } finally {
                        checking = false;
                        if (!settled && !run.controller.signal.aborted) scheduleReconcile();
                      }
                    })();
                  }, Math.min(reconcileDelay, remaining));
                  reconcileTimer.unref?.();
                };
                scheduleReconcile();
              }
            }),
            run,
          );
        } finally {
          settled = true;
          if (reconcileTimer) clearTimeout(reconcileTimer);
          run.restoredAwaitingBackground = false;
        }
        run.wakeBackgroundWait = undefined;
        run.awaitingBackground = false;
        this.throwIfAborted(run);
        if (run.wokenByJobEnd) { run.wokenByJobEnd = false; await this.waitWithAbort(delay(250), run); }
      }
      const hadPriorResult = lastText.trim().length > 0;
      const maxAttempts = hadPriorResult ? 3 : 12;
      let lastContextStamp: string | undefined;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        this.throwIfAborted(run);
        await this.waitWithAbort(Promise.resolve(this.ctx.session.wait({ sessionID: childSessionID })), run);
        this.throwIfAborted(run);
        let info = await this.ctx.session.get({ sessionID: childSessionID }).catch(() => undefined);
        if (!info) throw new SubagentFailure("CHILD_FAILED", "OpenCode subagent child session was not found");
        this.checkChildModel(run, info);
        let contextStamp = sessionContextStamp(info);
        let resumeTimedOutWithoutStart = false;
        if (waitingForResumeStart && resumeBaseline) {
          const hasStartedNewTurn = (candidate: SessionInfo, stamp: string): boolean => {
            const idle = typeof candidate.time?.idle === "number" && Number.isFinite(candidate.time.idle) ? candidate.time.idle : undefined;
            const busy = typeof candidate.time?.busy === "number" && Number.isFinite(candidate.time.busy) ? candidate.time.busy : undefined;
            return isChildSessionBusy(candidate)
              || idle !== resumeBaseline.prevIdleAt
              || (busy !== undefined && busy > (resumeBaseline.prevIdleAt ?? 0))
              || stamp !== resumeBaseline.prevContextStamp;
          };
          while ((info.outcome === "interrupted" || info.outcome === "failed") && !hasStartedNewTurn(info, contextStamp)) {
            const remaining = resumeDeadline - Date.now();
            if (remaining <= 0) {
              resumeTimedOutWithoutStart = true;
              break;
            }
            await this.waitWithAbort(delay(Math.min(150, Math.max(20, remaining))), run);
            this.throwIfAborted(run);
            await this.waitWithAbort(Promise.resolve(this.ctx.session.wait({ sessionID: childSessionID })), run);
            this.throwIfAborted(run);
            info = await this.ctx.session.get({ sessionID: childSessionID }).catch(() => undefined);
            if (!info) throw new SubagentFailure("CHILD_FAILED", "OpenCode subagent child session was not found");
            this.checkChildModel(run, info);
            contextStamp = sessionContextStamp(info);
          }
          if (!resumeTimedOutWithoutStart && hasStartedNewTurn(info, contextStamp)) waitingForResumeStart = false;
        }
        const isFinalAttempt = attempt === maxAttempts - 1;
        const isErrorOutcome = info.outcome === "failed" || info.outcome === "interrupted";
        const shouldFetchContext = isErrorOutcome || isFinalAttempt || lastContextStamp === undefined || contextStamp !== lastContextStamp;
        if (shouldFetchContext) {
          const messagesResult = await this.ctx.session.context({ sessionID: childSessionID }).then(
            (value) => ({ ok: true as const, value }),
            () => ({ ok: false as const, value: [] as any[] }),
          );
          lastContextStamp = contextStamp;
          if (isErrorOutcome) {
            const outcomeMessages = messagesResult.value;
            const lastAssistant = Array.isArray(outcomeMessages) ? scanLatestAssistant(outcomeMessages, 0).assistant : undefined;
            const contextError = lastAssistant?.error !== undefined ? sanitizeText(errorText(lastAssistant.error)) : "";
            const infoError = info.error !== undefined ? sanitizeText(errorText(info.error)) : "";
            const detail = contextError || infoError;
            if (!isChildSessionBusy(info)) run.childSettled = true;
            if (resumeTimedOutWithoutStart) throw new SubagentFailure("CHILD_INTERRUPTED", detail || "OpenCode subagent child did not restart after reload");
            throw new SubagentFailure(info.outcome === "interrupted" ? "CHILD_INTERRUPTED" : "CHILD_FAILED", detail || `OpenCode subagent child ${info.outcome === "interrupted" ? "was interrupted" : "failed"}`);
          }
          if (!messagesResult.ok) throw new SubagentFailure("CHILD_FAILED", "Could not read the OpenCode subagent child context");
          const messages = messagesResult.value;
          const scan = scanLatestAssistant(messages, turnPriorCount);
          const assistant = scan.assistant;
          if (assistant) {
            if (assistant.error !== undefined) throw new SubagentFailure("CHILD_FAILED", sanitizeText(errorText(assistant.error)) || "OpenCode subagent child failed");
            if (assistant.finish !== "tool-calls") {
              const text = (Array.isArray(assistant.content) ? assistant.content : []).filter((p: any) => p?.type === "text" && typeof p.text === "string" && p.text).map((p: any) => p.text).join("\n");
              if (text.trim()) {
                this.throwIfAborted(run);
                lastText = text;
                turnPriorCount = run.lastAssistantCount = scan.assistantCount;
                break;
              }
              if (assistant.time?.completed !== undefined || assistant.finish !== undefined) break;
            }
          }
        }
        if (attempt < maxAttempts - 1) await this.waitWithAbort(delay(150), run);
      }
      if (!this.hasRunningBackgroundWork(run)) {
        if (lastText.trim()) return lastText;
        throw new SubagentFailure("EMPTY_RESPONSE", "OpenCode subagent child returned no text");
      }
      run.awaitingBackground = true;
    }
  }

  private detectChildDrift(expected: { readonly agent: string; readonly model: SubagentModel }, info: SessionInfo): { readonly code: "AGENT_DRIFT" | "MODEL_DRIFT"; readonly message: string } | undefined {
    const model = parseModelObject(info.model);
    if (!model || !isAllowedSubagentModel(model) || !isModelSame(expected.model, model)) return { code: "MODEL_DRIFT", message: modelDriftMessage(expected.model, model) };
    const agent = nonEmpty(info.agent);
    return agent !== expected.agent ? { code: "AGENT_DRIFT", message: agentDriftMessage(expected.agent, agent) } : undefined;
  }

  private checkChildModel(run: SubagentRun, info: SessionInfo): void {
    const drift = this.detectChildDrift(run, info);
    if (drift) throw new SubagentFailure(drift.code, drift.message);
  }

  private isDeniedAction = (lowerAction: string, namespace: string, run: ChildGuardRun) => {
    if (run.model.providerID.toLowerCase() === ACP_PROVIDER_ID && lowerAction.startsWith("antigravity.") && !namespace) {
      const suffix = lowerAction.slice("antigravity.".length);
      if (BLOCKED_AGY_CHILD_ANTIGRAVITY_ACTIONS.has(lowerAction) || isBlockedSubagentName(suffix)) return "blocked" as const;
      return run.readOnly && EDIT_ACTIONS.has(suffix) ? ("readonly" as const) : undefined;
    }
    return (isBlockedSubagentName(lowerAction, namespace) || lowerAction === "agy") ? "blocked" as const
      : (run.readOnly && EDIT_ACTIONS.has(lowerAction)) ? "readonly" as const : undefined;
  };

  private childStepOutputIds(run: ChildGuardRun): readonly string[] {
    if (run.model.providerID.toLowerCase() !== ACP_PROVIDER_ID || !run.childSessionID) return [];
    const ids = this.getChildAcpSessionIDs?.(run.childSessionID);
    if (Array.isArray(ids) && ids.length > 0) return ids.filter((id): id is string => typeof id === "string" && id.length > 0);
    const single = this.getChildAcpSessionID?.(run.childSessionID);
    return single ? [single] : [];
  }

  private childStepOutputMatcher(run: ChildGuardRun): ((candidate: string) => boolean) | undefined {
    const ids = this.childStepOutputIds(run);
    return ids.length === 0 ? undefined
      : (candidate: string) => isChildStepOutputCandidate(candidate) && ids.some((id) => isChildStepOutputPath(run.parentCwd, candidate, id, this.homeDir));
  }

  private async isChildStepOutputPathForRun(run: ChildGuardRun, candidate: string): Promise<boolean> {
    if (!isChildStepOutputCandidate(candidate)) return false;
    for (const id of this.childStepOutputIds(run)) if (await isChildStepOutputPathAsync(run.parentCwd, candidate, id, this.homeDir)) return true;
    return false;
  }

  private async buildShellStepOutputMatcher(run: ChildGuardRun, commands: readonly string[]): Promise<(candidate: string) => boolean> {
    const sources = commands.filter(isChildStepOutputCandidate);
    if (sources.length === 0) return () => false;
    const baseMatcher = this.childStepOutputMatcher(run);
    if (!baseMatcher) return () => false;
    const candidates = new Set<string>();
    const addCandidate = (raw: string) => {
      for (const v of [raw.trim(), raw.replace(/^["'`]+|["'`,;]+$/g, ""), raw.replace(/\\\\/g, "\\"), raw.replace(/\\(.)/g, "$1")]) {
        if (v && v.length <= 1024 && isChildStepOutputCandidate(v)) candidates.add(v);
      }
    };
    for (const src of sources) {
      for (const text of src.includes("\\") ? [src, src.replace(/\\"/g, '"')] : [src]) {
        for (const tok of text.split(/[\s"'`()[\]{},;<>|&=]+/)) addCandidate(tok);
        for (const m of text.match(QUOTED_SHELL_PATH_RE) ?? []) addCandidate(m.slice(1, -1));
        for (const m of text.match(UNQUOTED_SHELL_PATH_RE) ?? []) addCandidate(m);
      }
    }
    await Promise.all([...candidates].map((candidate) => resolveResourcePathAsync(run.parentCwd, candidate, this.homeDir).catch(() => undefined)));
    const memo = new Map<string, boolean>();
    return (candidate: string): boolean => {
      const cached = memo.get(candidate);
      if (cached !== undefined) return cached;
      const allowed = baseMatcher(candidate);
      memo.set(candidate, allowed);
      return allowed;
    };
  }

  private async evaluatePermission(event: any): Promise<void> {
    try {
      const run = this.resolveGuardedChildRun(event.sessionID);
      if (event.action === SUBAGENT_PERMISSION_ACTION) {
        if (run) { event.effect = "deny"; event.message = "OpenCode subagent child sessions cannot start another subagent."; }
        else if (event.effect !== "deny" && event.effect !== "allow") {
          // Only the bridge's own requests carry a run ID; OpenCode's native subagent requests stay untouched.
          const active = typeof event.metadata?.runID === "string" ? this.runs.get(event.metadata.runID) : undefined;
          if (active?.parentSessionID !== event.sessionID) return;
          active.askedUserForApproval = true;
          event.effect = "ask";
          const desc = typeof event.metadata?.description === "string" ? sanitizeText(event.metadata.description, [], 200) : "";
          const agentLabel = sanitizeText(nonEmpty(event.metadata?.agent) || nonEmpty(active?.agent) || "subagent", [], 64) || "subagent";
          const modelLabel = sanitizeText(nonEmpty(event.metadata?.model) || (active?.model ? formatModel(active.model) : ""), [], 160);
          const modelSuffix = modelLabel ? `, ${modelLabel}` : "";
          event.message = desc
            ? `Approve one OpenCode subagent (${agentLabel}${modelSuffix}) for "${desc}" from this Antigravity session.`
            : `Approve one OpenCode subagent (${agentLabel}${modelSuffix}) from this Antigravity session.`;
        }
        return;
      }
      if (!run) return;
      const action = String(event.action ?? "").toLowerCase();
      const metaTool = run.model.providerID.toLowerCase() === ACP_PROVIDER_ID ? nonEmpty(event.metadata?.tool).toLowerCase() : "";
      const denied = this.isDeniedAction(action, nonEmpty(event.metadata?.namespace), run)
        ?? (metaTool ? this.isDeniedAction(`antigravity.${metaTool}`, "", run) : undefined);
      if (denied) { event.effect = "deny"; event.message = denied === "blocked" ? `Action ${event.action} is blocked by subagent safety policy.` : `Action ${event.action} is blocked for read-only OpenCode subagent sessions.`; return; }
      const resources = Array.isArray(event.resources) ? event.resources : [];
      const rawMetaPath = event.metadata?.path;
      const metaPath = typeof rawMetaPath === "string" && rawMetaPath.trim() ? rawMetaPath : undefined;
      const resourceIsTitle = event.metadata?.resourceIsTitle === true;
      const rawIncludes = event.metadata?.include;
      const metaIncludes = typeof rawIncludes === "string" ? (rawIncludes.trim() ? [rawIncludes] : []) : Array.isArray(rawIncludes) ? rawIncludes.filter((v: unknown): v is string => typeof v === "string" && Boolean(v.trim())) : [];
      const checked = [...new Set([...resources, ...(typeof rawMetaPath === "string" ? [rawMetaPath] : [])].filter((r): r is string => typeof r === "string"))];
      if (action === "shell" || action === "bash") {
        const isAllowedStepOutput = await this.buildShellStepOutputMatcher(run, checked);
        let sensitiveHit = false;
        for (const r of checked) {
          const hit = checkChildShellCommand(r, isAllowedStepOutput);
          if (hit?.kind === "agy") { event.effect = "deny"; event.message = "OpenCode subagent sessions cannot invoke agy."; return; }
          if (hit?.kind === "sensitive") sensitiveHit = true;
        }
        if (sensitiveHit) { event.effect = "deny"; event.message = SECRET_PATH_DENIAL_MESSAGE; return; }
        return;
      }
      const isReadOnlyAction = READ_SEARCH_ACTIONS.has(action);
      const pathTargets = (action === "grep" || action === "websearch" || resourceIsTitle ? (metaPath ? [metaPath] : [])
        : typeof rawMetaPath === "string" && metaPath !== undefined ? checked : [...new Set([...resources, ...(metaPath ? [metaPath] : [])])]).filter((r): r is string => typeof r === "string");
      if (action === "grep" && metaIncludes.some((inc) => isSensitiveResource(inc) || isSensitiveSearchGlobToken(inc))) { event.effect = "deny"; event.message = SECRET_PATH_DENIAL_MESSAGE; return; }
      const resolvedList = await Promise.all(pathTargets.map((r) => resolveResourcePathAsync(run.parentCwd, r, this.homeDir)));
      const resolvedTargets = new Map<string, string | undefined>(), stepOutputMemo = new Map<string, Promise<boolean>>(); pathTargets.forEach((r, i) => resolvedTargets.set(r, resolvedList[i]));
      const isStepOutput = (r: string) => stepOutputMemo.get(r) ?? stepOutputMemo.set(r, this.isChildStepOutputPathForRun(run, r)).get(r)!;
      for (let i = 0; i < pathTargets.length; i++) { const r = pathTargets[i], resolved = resolvedList[i], rawSensitive = isSensitiveResource(r) || (action === "glob" && isSensitiveSearchGlobToken(r));
        if ((rawSensitive || Boolean(resolved && isSensitiveExternalPath(resolved))) && !(isReadOnlyAction && await isStepOutput(r))) { event.effect = "deny"; event.message = SECRET_PATH_DENIAL_MESSAGE; return; }
      }
      if (isReadOnlyAction && event.effect !== "deny" && !(resourceIsTitle && action !== "grep" && pathTargets.length === 0)) {
        let inside = true;
        for (const r of pathTargets.length > 0 ? pathTargets : ["."]) {
          if (await isStepOutput(r)) continue;
          const p = resolvedTargets.has(r) ? resolvedTargets.get(r) : await resolveResourcePathAsync(run.parentCwd, r, this.homeDir);
          if (p && !isPathInsideRoot(run.parentCwd, p)) { inside = false; break; }
        }
        if (inside) event.effect = "allow";
      }
    } catch {
      event.effect = "deny";
      event.message = "OpenCode subagent permission could not be verified.";
    }
  }

  private prepareChildContext(event: any): void {
    try {
      const run = this.resolveGuardedChildRun(event.sessionID);
      if (run && isPlainRecord(event.tools)) for (const n of Object.keys(event.tools)) if (this.isDeniedAction(n.toLowerCase(), "", run)) delete event.tools[n];
    } catch {}
  }

  private async beforeTool(event: any): Promise<void> {
    const run = this.resolveGuardedChildRun(event.sessionID);
    if (!run) return;
    const rawTool = String(event.tool ?? "unknown"), lower = rawTool.toLowerCase(), toolName = sanitizeText(rawTool, [], 120) || "unknown";
    const denied = this.isDeniedAction(lower, nonEmpty(event.info?.options?.namespace), run) ?? (run.readOnly ? this.isDeniedAction(nonEmpty(event.info?.options?.permission).toLowerCase(), "", run) : undefined);
    if (denied) throw new Error(denied === "blocked" ? `Tool ${toolName} is blocked by subagent safety policy.` : `Tool ${toolName} is blocked for read-only OpenCode subagent sessions.`);
    const args = isPlainRecord(event?.args) ? event.args : isPlainRecord(event?.input) ? event.input : {};
    const isReadOnlyTool = READ_SEARCH_ACTIONS.has(lower) || lower === "read_file" || lower === "view_file";
    if (lower === "shell" || lower === "bash") {
      const cmd = typeof args.command === "string" ? args.command : typeof args.CommandLine === "string" ? args.CommandLine : "";
      const hit = checkChildShellCommand(cmd, await this.buildShellStepOutputMatcher(run, [cmd]));
      if (hit) throw new Error(hit.kind === "agy" ? "OpenCode subagent sessions cannot invoke agy" : SECRET_PATH_DENIAL_MESSAGE);
    }
    const sensitiveSearch = (lower === "grep" && typeof args.include === "string" && args.include.trim() && (isSensitiveResource(args.include) || isSensitiveSearchGlobToken(args.include))) || (lower === "glob" && typeof args.pattern === "string" && args.pattern.trim() && (isSensitiveResource(args.pattern) || isSensitiveSearchGlobToken(args.pattern)));
    if (sensitiveSearch) throw new Error(SECRET_PATH_DENIAL_MESSAGE);
    for (const k of ["path", "filePath", "file_path", "targetPath", "directory", "cwd", "url"]) {
      const val = args[k];
      if (typeof val !== "string" || !val.trim()) continue;
      if (isReadOnlyTool && await this.isChildStepOutputPathForRun(run, val)) continue;
      if (isSensitiveResource(val)) throw new Error(SECRET_PATH_DENIAL_MESSAGE);
      if (k !== "url") {
        const res = await resolveResourcePathAsync(run.parentCwd, val, this.homeDir);
        if (res && (isSensitiveExternalPath(res) || isSensitiveRelativePath(path.relative(run.parentCwd, res), { blockGitDir: true }))) throw new Error(SECRET_PATH_DENIAL_MESSAGE);
      }
    }
  }

  private abortFailure = (run: SubagentRun) => new SubagentFailure(run.abortCode ?? "CANCELLED", run.abortMessage ?? "OpenCode subagent run was cancelled");
  private throwIfAborted(run: SubagentRun): void { if (run.controller.signal.aborted) throw this.abortFailure(run); }

  private waitWithAbort<T>(promise: Promise<T>, run: SubagentRun): Promise<T> {
    if (run.controller.signal.aborted) return Promise.reject(this.abortFailure(run));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(this.abortFailure(run));
      run.controller.signal.addEventListener("abort", onAbort, { once: true });
      promise.then((v) => { run.controller.signal.removeEventListener("abort", onAbort); resolve(v); }, (e) => { run.controller.signal.removeEventListener("abort", onAbort); reject(e); });
    });
  }

  private applyUnsettledPolicy(run: SubagentRun, removeIfUnsettled?: boolean): boolean {
    if (removeIfUnsettled === false || (run.abortCode === "DISPOSED" && run.promptDispatched === true)) run.preserveUnsettled = true;
    return run.preserveUnsettled ? false : (removeIfUnsettled ?? (run.abortCode !== "DISPOSED" || run.promptDispatched !== true));
  }

  private async cancelRun(run: SubagentRun, code: string, message: string, options?: { readonly removeIfUnsettled?: boolean }): Promise<void> {
    if (run.succeeded) return; if (!run.abortCode) { run.abortCode = code; run.abortMessage = message; }
    const removeIfUnsettled = this.applyUnsettledPolicy(run, options?.removeIfUnsettled); if (!run.controller.signal.aborted) run.controller.abort();
    await this.rejectPendingPermissions(run.parentSessionID, message, run.runID, 500);
    if (run.childSessionID && !run.childSettled && code !== "CHILD_INTERRUPTED" && code !== "CHILD_DELETED") await this.settleChild(run, { removeIfUnsettled });
    this.finishRun(run);
  }

  private async settleChild(run: SubagentRun, options?: { readonly removeIfUnsettled?: boolean }): Promise<void> {
    const childID = run.childSessionID; if (!childID || run.childSettled) return;
    const removeIfUnsettled = this.applyUnsettledPolicy(run, options?.removeIfUnsettled); if (run.settlePromise) return run.settlePromise;
    run.settlePromise = (async () => {
      await this.rejectPendingPermissions(childID, "Parent subagent run cancelled", undefined, 500);
      await this.withTimeout(Promise.resolve(this.ctx.session.interrupt({ sessionID: childID })), CHILD_INTERRUPT_MS).catch(() => {});
      let settled = (await this.withTimeout(Promise.resolve(this.ctx.session.wait({ sessionID: childID })).then(() => true, () => false), CHILD_SETTLE_MS)) === true;
      if (!settled && removeIfUnsettled && !run.preserveUnsettled) {
        settled = (await this.withTimeout(Promise.resolve(this.ctx.session.remove({ sessionID: childID })).then(() => true, () => false), CHILD_SETTLE_MS)) === true;
      }
      // A lifecycle event that landed while waiting already proved the child stopped, so it wins over a failed wait.
      if (!run.childSettled) { run.childSettled = true; run.guardUnsettled = !settled; }
      if (!run.guardUnsettled && this.unsettledChildGuards.get(childID)?.runID === run.runID) this.unsettledChildGuards.delete(childID);
    })().finally(() => { run.settlePromise = undefined; });
    await run.settlePromise;
  }

  private finishRun(run: SubagentRun): void {
    this.wakeBackground(run);
    run.backgroundJobs.clear();
    run.activeJobs.clear();
    run.persistentShellIds.clear();
    run.awaitingBackground = false;
    run.idleHasBackground = false;
    run.wokenByJobEnd = false;
    this.runs.delete(run.runID);
    let parentDrained = false;
    const parentSet = this.parentRuns.get(run.parentSessionID);
    if (parentSet) {
      parentSet.delete(run.runID);
      if (parentSet.size === 0) { this.parentRuns.delete(run.parentSessionID); parentDrained = true; }
    }
    const claimedChildID = run.childSessionID ?? run.continueSessionID;
    if (claimedChildID && this.childRuns.get(claimedChildID) === run) {
      this.childRuns.delete(claimedChildID);
      if (run.childSessionID && !run.succeeded && !this.disposed && (!run.childSettled || run.guardUnsettled)) this.retainUnsettledGuard(run, run.childSessionID);
    }
    if (parentDrained && !this.disposed) { try { this.onParentRunsDrainedCb?.(run.parentSessionID); } catch {} }
  }

  private async withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([promise, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); (timer as any).unref?.(); })]);
    } finally { clearTimeout(timer); }
  }

  private async disposeHooks(): Promise<void> {
    const regs = this.registrations.splice(0, this.registrations.length);
    await Promise.allSettled(regs.map((r) => Promise.resolve(r.dispose())));
  }
}
