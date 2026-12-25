import os from "node:os";
import path from "node:path";
import { scrubSecrets } from "./binary.js";
import { isPathInsideRoot, isSensitiveRelativePath, isSensitiveResource } from "./security.mjs";
import { WORKTREE_TOOL_CREATE, WORKTREE_TOOL_LIST, WORKTREE_TOOL_REMOVE, WORKTREE_TOOL_SESSION_MOVE } from "./worktree-bridge.js";

const PLUGIN_MCP_HASH_SUFFIX_RE =
  /^((?:mcp_)?(?:code|opencode[-_]code[-_]mode|opencode[-_]skill|opencode[-_]worktree|opencode[-_]subagent|opencode[-_]delegate))_[0-9a-f]{8}(?=$|[_:/])/i;

/** Strips Antigravity's `_<8-hex>` disambiguation suffix from plugin-owned MCP server/tool names. */
export function canonicalizePluginMcpToolName(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.replace(PLUGIN_MCP_HASH_SUFFIX_RE, "$1") : "";
}

export const isCodeModeToolName = (name: string): boolean =>
  /^(?:(?:mcp_)?code_execute|(?:mcp_)?opencode[-_]code[-_]mode(?:[_-]execute)?|(?:antigravity\.)?opencode[_-]execute)$/i.test(
    canonicalizePluginMcpToolName(name),
  );

type WorktreeToolKind = "list" | "create" | "remove" | "session_move";

const WORKTREE_KIND_SUFFIXES: ReadonlyArray<readonly [string, WorktreeToolKind]> = [
  [`_${WORKTREE_TOOL_SESSION_MOVE}`, "session_move"],
  [`_${WORKTREE_TOOL_LIST}`, "list"],
  [`_${WORKTREE_TOOL_CREATE}`, "create"],
  [`_${WORKTREE_TOOL_REMOVE}`, "remove"],
  ["_list", "list"],
  ["_create", "create"],
  ["_remove", "remove"],
];

/** Resolves the `opencode-worktree` tool behind an ACP or MCP tool name. */
export function resolveWorktreeToolKind(name: string): WorktreeToolKind | undefined {
  const lower = name.trim().toLowerCase();
  return WORKTREE_KIND_SUFFIXES.find(([suffix]) => lower.endsWith(suffix))?.[1];
}

/** Resolves a permission resource path against a session directory, expanding `~`. */
export function resolvePermissionDirectory(raw: string, cwd: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
}

const SHELL_COMMAND_ARITY: Readonly<Record<string, number>> = Object.fromEntries([
  ...[
    "git", "npm", "pnpm", "yarn", "bun", "cargo", "rustup", "go", "deno", "uv", "pip", "pip3", "poetry", "pdm", "rye",
    "conda", "docker", "podman", "kubectl", "helm", "gh", "glab", "dotnet", "terraform", "tofu", "aws", "gcloud", "az",
    "fly", "flyctl", "wrangler", "supabase", "vercel", "prisma", "nx", "turbo", "brew", "winget", "scoop", "choco",
    "composer", "bundle", "mix", "swift", "gradle", "mvn", "opencode", "tear",
  ].map((k) => [k, 2] as const),
  ...[
    "npm run", "pnpm run", "yarn run", "bun run", "docker compose", "podman compose", "git worktree", "git stash",
    "git submodule", "git remote", "cargo nextest", "go tool", "uv pip", "uv tool", "gh pr", "gh issue", "gh run",
    "gh workflow", "gh repo", "gh release", "kubectl config", "terraform state", "terraform workspace", "aws s3", "gcloud config",
  ].map((k) => [k, 3] as const),
]);

const UNSAFE_SHELL_SAVE_COMMANDS = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "ash", "cmd", "powershell", "pwsh", "wsl",
  "env", "sudo", "su", "doas", "runas", "exec", "eval", "source", "xargs", "nohup", "timeout", "watch", "time", "nice", "ionice", "chroot", "strace", "ltrace",
  "node", "python", "python3", "py", "ruby", "perl", "php", "lua", "awk", "gawk", "sed", "npx", "pnpx", "bunx", "uvx", "pipx", "agy", "antigravity",
  "rm", "rmdir", "rd", "del", "erase", "mv", "move", "dd", "mkfs", "fdisk", "parted", "mount", "umount", "chmod", "chown", "chgrp", "icacls", "takeown", "attrib",
  "kill", "pkill", "killall", "taskkill", "shutdown", "reboot", "halt", "poweroff", "reg", "regedit", "setx", "net", "netsh", "sc", "schtasks", "crontab", "at",
  "systemctl", "service", "launchctl", "diskpart", "format", "cipher", "find", "tar", "zip", "unzip", "7z",
  "remove-item", "ri", "move-item", "mi", "invoke-expression", "iex", "invoke-command", "icm", "invoke-webrequest", "iwr", "invoke-restmethod", "irm",
  "start-process", "saps", "stop-process", "spps", "set-content", "clear-content", "clc", "set-executionpolicy", "new-service", "remove-service",
  "curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "ncat", "netcat", "telnet", "ftp", "socat", "openssl", "gpg", "ssh-keygen", "ssh-add",
]);

const UNSAFE_SHELL_SAVE_SUBCOMMANDS = new Set([
  "git push", "git reset", "git clean", "git config", "git rm", "git filter-branch", "git filter-repo",
  "git worktree remove", "git worktree prune", "git remote add", "git remote set-url", "git remote remove",
  "npm exec", "npm publish", "npm unpublish", "npm login", "npm adduser", "npm token", "npm config",
  "pnpm dlx", "pnpm exec", "pnpm publish", "pnpm config", "yarn dlx", "yarn exec", "yarn publish", "yarn config",
  "bun x", "bun exec", "bun eval", "bun publish", "deno eval", "deno run", "uv run", "uv tool run",
  "docker run", "docker exec", "docker rm", "docker rmi", "docker system", "docker login", "docker push",
  "podman run", "podman exec", "podman rm", "podman rmi", "podman system", "podman login", "podman push",
  "kubectl exec", "kubectl delete", "kubectl apply", "kubectl edit", "kubectl patch", "kubectl cp", "kubectl auth",
  "terraform apply", "terraform destroy", "tofu apply", "tofu destroy",
  "gh auth", "gh secret", "gh api", "gh repo delete", "cargo publish", "cargo login",
]);

const SHELL_COMMAND_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;
const SHELL_SUBCOMMAND_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SHELL_DANGEROUS_FLAG_RE = /^(?:--exec(?:=|$)|--upload-pack(?:=|$)|--receive-pack(?:=|$)|--pre(?:=|$)|--checkpoint-action(?:=|$)|--config(?:=|$))/i;
export const PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const WIN_ENV_EXPANSION_RE = /%[A-Za-z_][A-Za-z0-9_]+%/;
const UNIX_ABS_ROOT_RE = /^\/(?:etc|tmp|var|usr|home|root|proc|sys|opt|dev|users|library|system)(?:\/|$)/i;

function isOutsideOrSensitiveRoot(resolvedRoot: string, resolvedCandidate: string): boolean {
  if (!isPathInsideRoot(resolvedRoot, resolvedCandidate)) return true;
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return Boolean(rel) && isSensitiveRelativePath(rel, { blockGitDir: true });
}

export function isUnsafeWorkspacePath(rawPath: string, resolvedSessionCwd: string): boolean {
  return isOutsideOrSensitiveRoot(resolvedSessionCwd, resolvePermissionDirectory(rawPath, resolvedSessionCwd));
}

function isExternalOrUnsafeShellPathToken(raw: string, cwd?: string): boolean {
  const cleaned = raw.replace(/^["']+|[",;']+$/g, "");
  if (!cleaned) return false;
  if (PARENT_TRAVERSAL_RE.test(cleaned) || cleaned === "~" || cleaned.startsWith("~/") || cleaned.startsWith("~\\") || /^\\\\/.test(cleaned)) return true;
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(cleaned);
  const isPosixAbs = cleaned.startsWith("/") && (process.platform !== "win32" || cleaned.indexOf("/", 1) !== -1 || UNIX_ABS_ROOT_RE.test(cleaned));
  if (isWinDrive || isPosixAbs) {
    return !cwd || isOutsideOrSensitiveRoot(path.resolve(cwd), isWinDrive ? path.win32.resolve(cleaned) : path.resolve(cleaned));
  }
  return isSensitiveResource(cleaned);
}

function tokenizeCleanShellCommand(trimmed: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "", inToken = false, quote: '"' | "'" | undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "`") return undefined;
    if (quote === "'") { if (ch === "'") quote = undefined; else current += ch; continue; }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < trimmed.length && ['"', "\\", "$", "`"].includes(trimmed[i + 1])) { current += trimmed[++i]; continue; }
      if (ch === "$" && /[({A-Za-z_@*#!?$0-9-]/.test(trimmed[i + 1] ?? "")) return undefined;
      if (ch === '"') quote = undefined; else current += ch;
      continue;
    }
    if (/[;&|<>(){}$]/.test(ch) || (ch === "#" && !inToken)) return undefined;
    if (ch === '"' || ch === "'") { quote = ch; inToken = true; }
    else if (ch === " " || ch === "\t") { if (inToken) { tokens.push(current); current = ""; inToken = false; } }
    else { current += ch; inToken = true; }
  }
  if (quote !== undefined) return undefined;
  if (inToken) tokens.push(current);
  return tokens.length > 0 ? tokens : undefined;
}

const SEARCH_SAVE_EXECUTABLES = new Set(["rg", "grep", "egrep", "fgrep", "findstr", "select-string"]);
const SEARCH_SAVE_PATTERN_OPTIONS = new Set(["--match", "--regexp", "--pattern", "-pattern"]);
const SEARCH_SAVE_SHORT_VALUE_FLAGS = new Set(["-g", "-t", "-T", "-A", "-B", "-C", "-m", "-f", "-d"]);
const SEARCH_SAVE_LONG_VALUE_FLAGS = new Set(["--glob", "--iglob", "--type", "--type-not", "--max-count", "--include", "--exclude", "--exclude-dir", "--directories", "--file"]);

function searchSavePatternExemptIndices(tokens: readonly string[], cmd0Key: string): Set<number> {
  const exempt = new Set<number>();
  let scanStart: number;
  if (SEARCH_SAVE_EXECUTABLES.has(cmd0Key)) {
    scanStart = 1;
  } else if (cmd0Key === "git" && tokens[1]?.toLowerCase() === "grep") {
    scanStart = 2;
  } else {
    return exempt;
  }

  let explicitPatternOptionSeen = false;
  let firstPositionalConsumed = false;
  let optionsEnded = false;
  let i = scanStart;
  while (i < tokens.length) {
    const value = tokens[i];
    if (!optionsEnded && value === "--") {
      optionsEnded = true;
      i += 1;
      continue;
    }
    if (!optionsEnded && value.startsWith("-") && value.length > 1) {
      const eq = value.indexOf("=");
      if (eq > 1) {
        const name = value.slice(0, eq);
        const lowerName = name.toLowerCase();
        if (SEARCH_SAVE_PATTERN_OPTIONS.has(lowerName)) {
          exempt.add(i);
          explicitPatternOptionSeen = true;
        } else if (lowerName === "--file" || name === "-f") {
          explicitPatternOptionSeen = true;
        }
        i += 1;
        continue;
      }
      if (value === "-e" || SEARCH_SAVE_PATTERN_OPTIONS.has(value.toLowerCase())) {
        if (i + 1 < tokens.length) exempt.add(i + 1);
        explicitPatternOptionSeen = true;
        i += 2;
        continue;
      }
      if (SEARCH_SAVE_SHORT_VALUE_FLAGS.has(value) || SEARCH_SAVE_LONG_VALUE_FLAGS.has(value.toLowerCase())) {
        if (value === "-f" || value.toLowerCase() === "--file") explicitPatternOptionSeen = true;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (!explicitPatternOptionSeen && !firstPositionalConsumed) {
      exempt.add(i);
      firstPositionalConsumed = true;
    }
    i += 1;
  }
  return exempt;
}

/** Derives an OpenCode `save` command-prefix pattern (e.g. `"git status *"`) for a single, clean ACP `shell` command. */
export function deriveSafeShellSavePattern(command: string, cwd?: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x08\x0a-\x1f\x7f]/.test(trimmed) || scrubSecrets(trimmed) !== trimmed || WIN_ENV_EXPANSION_RE.test(trimmed)) return undefined;
  const tokens = tokenizeCleanShellCommand(trimmed);
  if (!tokens) return undefined;
  const cmd0 = tokens[0];
  if (!SHELL_COMMAND_NAME_RE.test(cmd0)) return undefined;
  const cmd0Key = cmd0.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "");
  const exemptPatterns = searchSavePatternExemptIndices(tokens, cmd0Key);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (SHELL_DANGEROUS_FLAG_RE.test(token)) return undefined;
    if (exemptPatterns.has(i)) continue;
    if (isExternalOrUnsafeShellPathToken(token, cwd)) return undefined;
    const eq = token.indexOf("=");
    if (eq > 0 && eq < token.length - 1 && isExternalOrUnsafeShellPathToken(token.slice(eq + 1), cwd)) return undefined;
  }
  const cmd0Base = cmd0Key.replace(/\d+(?:\.\d+)*$/, "");
  if (UNSAFE_SHELL_SAVE_COMMANDS.has(cmd0Key) || (cmd0Base && cmd0Base !== cmd0Key && UNSAFE_SHELL_SAVE_COMMANDS.has(cmd0Base))) return undefined;

  const lowerTokens = [cmd0Key, ...tokens.slice(1).map((t) => t.toLowerCase())];
  const arity = (lowerTokens.length >= 2 ? SHELL_COMMAND_ARITY[lowerTokens.slice(0, 2).join(" ")] : undefined) ?? SHELL_COMMAND_ARITY[cmd0Key] ?? 1;
  if (tokens.length < arity) return undefined;
  for (let i = 1; i < arity; i += 1) if (!SHELL_SUBCOMMAND_TOKEN_RE.test(tokens[i])) return undefined;
  for (let len = 2; len <= Math.min(3, tokens.length); len += 1) {
    if (UNSAFE_SHELL_SAVE_SUBCOMMANDS.has(lowerTokens.slice(0, len).join(" "))) return undefined;
  }
  const prefix = tokens.slice(0, arity).join(" ");
  return !prefix || /[*?[\]]/.test(prefix) ? undefined : `${prefix} *`;
}

type PermissionRejectionKind = "blocked" | "corrected" | "declined";
interface ClassifiedPermissionRejection { readonly kind: PermissionRejectionKind; readonly message?: string; }
export interface RecordedPermissionDenial {
  readonly kind: PermissionRejectionKind;
  readonly action: string;
  readonly tool: string;
  readonly resource?: string;
  readonly agent?: string;
  readonly message?: string;
}

export const PERMISSION_CONTINUE_PREFIX = "[OpenCode permission notice]";
const PERMISSION_REJECTION_MAX_DEPTH = 3;
const PERMISSION_REJECTION_MESSAGE_MAX = 500;
const TAG_KIND_MAP: Record<string, PermissionRejectionKind> = { BlockedError: "blocked", CorrectedError: "corrected", DeclinedError: "declined" };

function collectPermissionErrorNodes(error: unknown, depth = 0, nodes: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (depth >= PERMISSION_REJECTION_MAX_DEPTH || !error || typeof error !== "object") return nodes;
  const record = error as Record<string, unknown>;
  if (nodes.includes(record)) return nodes;
  nodes.push(record);
  for (const key of ["error", "cause", "metadata"] as const) {
    if (record[key] && typeof record[key] === "object") collectPermissionErrorNodes(record[key], depth + 1, nodes);
  }
  return nodes;
}

function readPermissionErrorText(value: unknown): string {
  if (typeof value !== "string") return "";
  const scrubbed = scrubSecrets(value).trim();
  return scrubbed.length > PERMISSION_REJECTION_MESSAGE_MAX ? scrubbed.slice(0, PERMISSION_REJECTION_MESSAGE_MAX) : scrubbed;
}

/** Classifies a rejected `permission.assert()` outcome into a blocked, corrected, or declined rejection. */
export function classifyPermissionAssertError(error: unknown): ClassifiedPermissionRejection {
  const root = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const outer = readPermissionErrorText(root?.message);
  const nodes = collectPermissionErrorNodes(error);
  for (const rec of nodes) {
    const kind = [rec._tag, rec.name].map((r) => (typeof r === "string" ? TAG_KIND_MAP[r.trim().replace(/^.*\./, "")] : undefined)).find(Boolean);
    if (!kind) continue;
    if (kind === "declined") return { kind: "declined" };
    const message = [rec[kind === "blocked" ? "reason" : "feedback"], rec.message, outer].map(readPermissionErrorText).find(Boolean);
    return message ? { kind, message } : { kind };
  }
  for (const rec of nodes) {
    const feedback = typeof rec.feedback === "string" ? readPermissionErrorText(rec.feedback) : "";
    if (feedback) return { kind: "corrected", message: feedback };
  }
  for (const rec of nodes) {
    const reason = typeof rec.reason === "string" ? readPermissionErrorText(rec.reason) : "";
    if (reason) return { kind: "blocked", message: reason };
  }
  return { kind: "declined" };
}

function permissionDenialFields(denial: RecordedPermissionDenial) {
  return {
    action: readPermissionErrorText(denial.action) || "the requested action",
    tool: readPermissionErrorText(denial.tool) || "unknown",
    target: denial.resource ? readPermissionErrorText(denial.resource) : "",
    agent: denial.agent ? readPermissionErrorText(denial.agent) : "",
    message: denial.message ? readPermissionErrorText(denial.message) : "",
  };
}

/** Builds the synthetic continuation prompt that tells the model how to proceed after a rejection. */
export function buildPermissionContinuationPrompt(denial: RecordedPermissionDenial): string {
  const { action, tool, target, agent, message } = permissionDenialFields(denial);
  const targetText = target ? `, target ${target}` : "";
  if (denial.kind === "corrected") {
    return `${PERMISSION_CONTINUE_PREFIX} The user rejected permission for action ${action} (tool ${tool}${targetText})${message ? ` with feedback: ${message}` : " without feedback"}. Follow the user's feedback and continue the task without performing the rejected action.`;
  }
  const agentText = agent ? `, active agent ${agent}` : "";
  const reasonText = message ? ` with reason: ${message}` : "";
  return `${PERMISSION_CONTINUE_PREFIX} OpenCode's permission policy denied ${action} (tool ${tool}${targetText}${agentText})${reasonText}. Do not repeat or circumvent the denied action. Continue with the permitted actions and workflows available to you, and report what cannot be done without that permission.`;
}

/** Builds the user-facing notice used when a silent rejection cannot auto-continue. */
export function buildPermissionStopNotice(denial: RecordedPermissionDenial): string {
  const { action, target, agent, message } = permissionDenialFields(denial);
  const targetText = target ? ` (${target})` : "";
  const headline = denial.kind === "corrected" ? `The user rejected permission for ${action}${targetText}.` : `OpenCode's permission policy denied ${action}${targetText}.`;
  return `${headline}${message ? ` Reason: ${message}` : ""} Antigravity stopped this turn.${agent ? ` Active agent: ${agent}.` : ""} Send a follow-up message to continue or switch agents.`;
}
