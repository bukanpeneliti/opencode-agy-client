import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpHttpMcpServer } from "./code-mode-config.js";
import { dispatchBaseMcpMethod, LoopbackMcpHttpServer, RpcError, sha256, type McpSessionCapability } from "./mcp-http.js";
import { isPathInsideRoot, isSensitiveResource, scrubSecrets } from "./security.mjs";

export const WORKTREE_MCP_SERVER_NAME = "opencode-worktree";
export const WORKTREE_TOOL_LIST = "worktree_list";
export const WORKTREE_TOOL_CREATE = "worktree_create";
export const WORKTREE_TOOL_REMOVE = "worktree_remove";
export const WORKTREE_TOOL_SESSION_MOVE = "session_move";

const SERVER_VERSION = "0.6.1";
const MAX_STRING_ARG_CHARS = 512;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

const SESSION_MOVE_NOTE =
  "Session move is queued and takes effect after this turn completes. End this turn without running destination-dependent edits or commands so the next turn starts in the destination directory.";

/** Matches ACP or MCP tool names belonging to the `opencode-worktree` server. */
export const isOpenCodeWorktreeToolName = (name: string): boolean =>
  /^(?:mcp_)?opencode[-_]worktree(?:_[0-9a-f]{8})?(?:_(?:worktree_(?:list|create|remove)|session_move))?$/i.test(name.trim());

/** Minimal `ctx.worktree` interface required to list, create, and remove OpenCode worktrees. */
export interface OpenCodeWorktreeApi {
  list?(input: { readonly projectID: string }): Promise<any>;
  refresh?(input: { readonly projectID: string }): Promise<void>;
  create?(input: {
    readonly projectID: string;
    readonly name?: string;
    readonly branch?: string;
    readonly from?: string;
    readonly directory?: string;
  }): Promise<any>;
  remove?(input: { readonly projectID: string; readonly directory: string; readonly force: boolean }): Promise<void>;
}

/** Minimal `ctx.session` interface required to move the current session. */
export interface OpenCodeSessionMoveApi {
  move?(input: { readonly sessionID: string; readonly directory: string; readonly delivery?: "steer" | "queue" }): Promise<void>;
}

/** Host APIs the `opencode-worktree` server needs from the OpenCode plugin context. */
export interface OpenCodeWorktreeHostContext {
  readonly projectID?: string;
  readonly worktree?: OpenCodeWorktreeApi;
  readonly session?: OpenCodeSessionMoveApi;
  readonly permission?: {
    assert(input: {
      readonly sessionID: string;
      readonly agent?: string;
      readonly action: string;
      readonly resources: readonly string[];
      readonly metadata?: Record<string, unknown>;
    }): Promise<void>;
  };
}

/**
 * Builds the prompt instruction block that points Antigravity at the `opencode-worktree` server.
 *
 * @param toolNames Tool names advertised by the attached server, in host order.
 * @returns A compact `[OpenCode worktrees]` block, or `undefined` when no tool is available.
 */
export function buildOpenCodeWorktreeInstructionBlock(toolNames: readonly string[]): string | undefined {
  const available = toolNames.filter((name) => name.trim().length > 0);
  if (available.length === 0) return undefined;
  const lines = [
    "[OpenCode worktrees]",
    `Use the ${WORKTREE_MCP_SERVER_NAME} MCP server tools for OpenCode worktree management and for moving this session to another directory. Available tools: ${available.join(", ")}.`,
  ];
  if (available.includes(WORKTREE_TOOL_SESSION_MOVE)) {
    lines.push(
      `\`${WORKTREE_TOOL_SESSION_MOVE}\` is queued and takes effect after the current turn completes. End the turn after calling it without running destination-dependent edits or commands so the next turn starts in the destination directory.`,
    );
  }
  if (available.includes(WORKTREE_TOOL_CREATE)) {
    lines.push(
      `Omit \`directory\` in \`${WORKTREE_TOOL_CREATE}\` so OpenCode's configured \`worktree.directory\` applies as the parent directory. Pass \`name\` for the leaf folder and \`branch\` only for an existing starting ref.`,
    );
  }
  return lines.join("\n");
}

type ToolResult = { readonly content: Array<{ readonly type: "text"; readonly text: string }>; readonly isError?: boolean };
type Validated<T> = { readonly value: T } | { readonly error: string };

interface WorktreeSessionCapability extends McpSessionCapability {
  cwd: string;
}

interface RecordedWorktree {
  readonly directory: string;
  readonly strategy?: string;
}

interface ExtractedWorktreeError {
  readonly message: string;
  readonly forceRequired: boolean;
}

const FORCE_REQUIRED_MESSAGE_RE =
  /\buse --force\b|contains modified or untracked files|\bforceRequired\b/i;

function extractWorktreeError(error: unknown, seen = new Set<unknown>()): ExtractedWorktreeError | undefined {
  if (typeof error === "string") {
    const trimmed = error.trim();
    if (trimmed && FORCE_REQUIRED_MESSAGE_RE.test(trimmed)) {
      return { message: trimmed, forceRequired: true };
    }
    return undefined;
  }
  if (!error || typeof error !== "object" || seen.has(error)) return undefined;
  seen.add(error);
  const record = error as Record<string, unknown>;
  const data =
    record.data && typeof record.data === "object" && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : undefined;
  const tag = typeof record._tag === "string" ? record._tag : "";
  const name = typeof record.name === "string" ? record.name : "";
  const isWorktreeError =
    tag === "WorktreeError" ||
    name === "WorktreeError" ||
    /worktree/i.test(tag) ||
    /worktree/i.test(name);
  const ownMessage = typeof record.message === "string" ? record.message.trim() : "";
  if (data && (isWorktreeError || typeof data.forceRequired === "boolean")) {
    const rawMessage =
      typeof data.message === "string" && data.message.trim() ? data.message.trim() : ownMessage;
    return {
      message: rawMessage || "Worktree operation failed.",
      forceRequired: data.forceRequired === true || FORCE_REQUIRED_MESSAGE_RE.test(rawMessage),
    };
  }
  if (typeof record.forceRequired === "boolean" || isWorktreeError) {
    return {
      message: ownMessage || "Worktree operation failed.",
      forceRequired: record.forceRequired === true || FORCE_REQUIRED_MESSAGE_RE.test(ownMessage),
    };
  }
  for (const key of ["cause", "error", "failure", "reason"] as const) {
    if (key in record) {
      const nested = extractWorktreeError(record[key], seen);
      if (nested) return nested;
    }
  }
  if (Array.isArray(record.reasons)) {
    for (const reason of record.reasons) {
      const nested = extractWorktreeError(reason, seen);
      if (nested) return nested;
    }
  }
  for (const sym of Object.getOwnPropertySymbols(error)) {
    const nested = extractWorktreeError((record as Record<symbol, unknown>)[sym], seen);
    if (nested) return nested;
  }
  if (ownMessage && FORCE_REQUIRED_MESSAGE_RE.test(ownMessage)) {
    return { message: ownMessage, forceRequired: true };
  }
  return undefined;
}

interface WorktreeHostOptions {
  readonly enabled?: boolean;
}

function fail(error: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: scrubSecrets(error) }] };
}

function scrubValue(value: unknown): unknown {
  if (typeof value === "string") return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(scrubValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = scrubValue(entry);
    return out;
  }
  return value;
}

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(scrubValue(value), null, 2) }] };
}

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function canonicalizeDirectory(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function expandDirectory(raw: string, cwd: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
}

function validateStringArg(raw: unknown, field: string): Validated<string> {
  if (typeof raw !== "string") return { error: `Parameter "${field}" must be a string.` };
  const value = raw.trim();
  if (!value) return { error: `Parameter "${field}" must be a non-empty string.` };
  if (value.length > MAX_STRING_ARG_CHARS) {
    return { error: `Parameter "${field}" exceeds the ${MAX_STRING_ARG_CHARS}-character limit.` };
  }
  if (CONTROL_CHARS_RE.test(value)) return { error: `Parameter "${field}" contains control characters.` };
  return { value };
}

function validateOptionalArgs<T extends string>(
  args: Record<string, unknown>,
  allowed: readonly T[],
): Validated<Partial<Record<T, unknown>>> {
  const unknownKey = Object.keys(args).find((key) => !allowed.includes(key as T));
  if (unknownKey) {
    return {
      error: `Unknown argument "${unknownKey}". Accepted arguments: ${allowed.length > 0 ? allowed.join(", ") : "none"}.`,
    };
  }
  return { value: args as Partial<Record<T, unknown>> };
}

function readArguments(raw: unknown): Validated<Record<string, unknown>> {
  if (raw === undefined || raw === null) return { value: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Tool arguments must be a JSON object." };
  }
  return { value: raw as Record<string, unknown> };
}

function normalizeRecordedWorktrees(raw: unknown): RecordedWorktree[] {
  const items: readonly unknown[] = Array.isArray(raw) ? raw : Array.isArray((raw as { data?: unknown } | undefined)?.data) ? ((raw as { data: readonly unknown[] }).data) : [];
  const out: RecordedWorktree[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const directory = (item as { directory?: unknown }).directory;
    if (typeof directory !== "string" || !directory.trim()) continue;
    const strategy = (item as { strategy?: unknown }).strategy;
    out.push({ directory, ...(typeof strategy === "string" && strategy.trim() ? { strategy: strategy.trim() } : {}) });
  }
  return out;
}

/** Serves the loopback HTTP MCP server (`opencode-worktree`) exposing OpenCode worktree control tools. */
export class WorktreeBridgeHost {
  readonly isEnabled: boolean;
  private readonly httpServer: LoopbackMcpHttpServer<WorktreeSessionCapability>;

  constructor(
    private readonly openCodeCtx: OpenCodeWorktreeHostContext,
    private readonly getSessionAgent: (sessionID: string) => string | undefined,
    options?: WorktreeHostOptions,
  ) {
    this.isEnabled = options?.enabled !== false;
    this.httpServer = new LoopbackMcpHttpServer<WorktreeSessionCapability>({
      label: WORKTREE_MCP_SERVER_NAME,
      maxBodyBytes: 256 * 1024,
      formatError: (err) => scrubSecrets(err instanceof Error ? err.message : String(err)),
      onRpc: (cap, message, signal) => this.handleRpc(cap, message, signal),
    });
  }

  private projectID(): string {
    const value = typeof this.openCodeCtx.projectID === "string" ? this.openCodeCtx.projectID.trim() : "";
    return value;
  }

  getAvailableToolNames(): string[] {
    const projectID = this.projectID();
    const worktree = this.openCodeCtx.worktree;
    const names: string[] = [];
    if (projectID && typeof worktree?.list === "function") names.push(WORKTREE_TOOL_LIST);
    if (projectID && typeof worktree?.create === "function") names.push(WORKTREE_TOOL_CREATE);
    if (
      projectID &&
      typeof worktree?.remove === "function" &&
      typeof worktree?.list === "function" &&
      typeof this.openCodeCtx.permission?.assert === "function"
    ) {
      names.push(WORKTREE_TOOL_REMOVE);
    }
    if (typeof this.openCodeCtx.session?.move === "function") names.push(WORKTREE_TOOL_SESSION_MOVE);
    return names;
  }

  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.isEnabled || this.httpServer.disposed) return undefined;
    if (this.getAvailableToolNames().length === 0) return undefined;
    try {
      await this.httpServer.ensureStarted();
    } catch (err) {
      if (this.httpServer.disposed) return undefined;
      throw err;
    }
    if (this.httpServer.disposed) return undefined;
    const resolvedCwd = path.resolve(cwd);
    const existing = this.httpServer.capabilities.get(sessionID);
    const sameCwd = existing !== undefined && pathKey(existing.cwd) === pathKey(resolvedCwd);
    const token = sameCwd ? existing.token : crypto.randomBytes(32).toString("hex");
    const tokenHash = sameCwd ? existing.tokenHash : sha256(token);
    this.httpServer.capabilities.set(sessionID, { sessionID, cwd: resolvedCwd, token, tokenHash });
    return {
      type: "http",
      name: WORKTREE_MCP_SERVER_NAME,
      url: this.httpServer.urlForSession(sessionID),
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    };
  }

  async revokeSession(sessionID: string): Promise<void> {
    this.httpServer.capabilities.delete(sessionID);
  }

  getStatusInfo(): { readonly enabled: boolean; readonly tools: readonly string[]; readonly activeSessions: number } {
    return {
      enabled: this.isEnabled,
      tools: this.getAvailableToolNames(),
      activeSessions: this.httpServer.capabilities.size,
    };
  }

  async dispose(): Promise<void> {
    await this.httpServer.dispose();
  }

  private getInstructions(): string {
    const tools = this.getAvailableToolNames();
    if (tools.length === 0) return "OpenCode worktree control.";
    const lines = [
      `OpenCode worktree control for the current project. Use the ${WORKTREE_MCP_SERVER_NAME} MCP server tools: ${tools.join(", ")}.`,
    ];
    if (tools.includes(WORKTREE_TOOL_SESSION_MOVE)) {
      lines.push(
        `${WORKTREE_TOOL_SESSION_MOVE} is queued and takes effect after the current turn completes; end the turn without destination-dependent edits or commands.`,
      );
    }
    if (tools.includes(WORKTREE_TOOL_CREATE)) {
      lines.push(
        `Omit ${WORKTREE_TOOL_CREATE} directory so OpenCode's configured worktree.directory applies as the parent directory; pass name for the leaf folder and branch only for an existing starting ref.`,
      );
    }
    return lines.join(" ");
  }

  private async handleRpc(cap: WorktreeSessionCapability, message: any, _signal: AbortSignal): Promise<unknown> {
    const method = String(message.method);
    const params = message.params ?? {};
    const base = await dispatchBaseMcpMethod({
      serverName: WORKTREE_MCP_SERVER_NAME,
      version: SERVER_VERSION,
      method,
      params,
      getInstructions: () => this.getInstructions(),
    });
    if (base !== undefined) return base;

    if (method === "tools/list") {
      return { tools: this.listTools() };
    }

    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      const args = readArguments(params?.arguments);
      if ("error" in args) return fail(args.error);
      return this.callTool(cap, toolName, args.value);
    }

    throw new RpcError(-32601, `Method not found: ${method}`);
  }

  private listTools(): ReadonlyArray<Record<string, unknown>> {
    const tools: Array<Record<string, unknown>> = [];
    for (const name of this.getAvailableToolNames()) {
      switch (name) {
        case WORKTREE_TOOL_LIST: {
          const canRefresh = typeof this.openCodeCtx.worktree?.refresh === "function";
          tools.push({
            name,
            description: canRefresh
              ? "List OpenCode worktrees recorded for this project. Pass refresh: true to reconcile worktrees created or deleted outside OpenCode first."
              : "List OpenCode worktrees recorded for this project.",
            inputSchema: {
              type: "object",
              properties: canRefresh
                ? {
                    refresh: {
                      type: "boolean",
                      description: "When true, reconcile OpenCode's recorded worktree inventory from Git before listing.",
                    },
                  }
                : {},
              additionalProperties: false,
            },
          });
          break;
        }
        case WORKTREE_TOOL_CREATE:
          tools.push({
            name,
            description:
              "Create an OpenCode worktree for this project and return its directory. Omitting directory uses OpenCode's configured worktree.directory parent, or OpenCode's default data directory, and OpenCode creates the worktree subdirectory under that parent. Relative and ~ paths resolve against the current session directory.",
            inputSchema: {
              type: "object",
              properties: {
                name: { type: "string", description: "Optional leaf directory name created under the parent directory." },
                branch: {
                  type: "string",
                  description:
                    "Optional existing Git starting ref (branch, tag, or commit) to base the new worktree on. This selects the base commit and does not create a new branch name.",
                },
                from: {
                  type: "string",
                  description: "Optional source checkout directory path (absolute, relative, or ~, resolved against the current session directory).",
                },
                directory: {
                  type: "string",
                  description: "Optional parent directory override for new worktrees. Omit it to use OpenCode's configured worktree.directory.",
                },
              },
              additionalProperties: false,
            },
          });
          break;
        case WORKTREE_TOOL_REMOVE:
          tools.push({
            name,
            description:
              "Remove a recorded OpenCode worktree after an edit permission decision. Refuses unrecorded directories and the current session directory.",
            inputSchema: {
              type: "object",
              properties: {
                directory: { type: "string", description: "Directory of a recorded worktree to remove." },
                force: { type: "boolean", description: "Remove even when the worktree has local changes." },
              },
              required: ["directory"],
              additionalProperties: false,
            },
          });
          break;
        case WORKTREE_TOOL_SESSION_MOVE:
          tools.push({
            name,
            description:
              "Move this session to another directory. The move is queued and takes effect after the current turn completes.",
            inputSchema: {
              type: "object",
              properties: {
                directory: { type: "string", description: "Destination directory. Relative paths and ~ resolve against the current session directory." },
              },
              required: ["directory"],
              additionalProperties: false,
            },
          });
          break;
        default:
          break;
      }
    }
    return tools;
  }

  private async callTool(cap: WorktreeSessionCapability, toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (toolName) {
      case WORKTREE_TOOL_LIST:
        return this.callList(args);
      case WORKTREE_TOOL_CREATE:
        return this.callCreate(cap, args);
      case WORKTREE_TOOL_REMOVE:
        return this.callRemove(cap, args);
      case WORKTREE_TOOL_SESSION_MOVE:
        return this.callSessionMove(cap, args);
      default:
        return fail(`Unknown tool: ${toolName}. Available tools: ${this.getAvailableToolNames().join(", ") || "none"}.`);
    }
  }

  private async callList(args: Record<string, unknown>): Promise<ToolResult> {
    const parsed = validateOptionalArgs(args, ["refresh"] as const);
    if ("error" in parsed) return fail(parsed.error);
    const refreshRaw = parsed.value.refresh;
    if (refreshRaw !== undefined && typeof refreshRaw !== "boolean") return fail('Parameter "refresh" must be a boolean.');
    const list = this.openCodeCtx.worktree?.list;
    const projectID = this.projectID();
    if (typeof list !== "function" || !projectID) return fail("worktree_list is unavailable in this OpenCode host.");
    if (refreshRaw === true && typeof this.openCodeCtx.worktree?.refresh === "function") {
      try {
        await this.openCodeCtx.worktree.refresh.call(this.openCodeCtx.worktree, { projectID });
      } catch (error) {
        const worktreeError = extractWorktreeError(error);
        const detail = worktreeError?.message ?? (error instanceof Error ? error.message : String(error));
        return fail(`Failed to refresh OpenCode worktrees: ${detail}`);
      }
    }
    const raw = await list.call(this.openCodeCtx.worktree, { projectID });
    return ok({ worktrees: normalizeRecordedWorktrees(raw) });
  }

  private async callCreate(cap: WorktreeSessionCapability, args: Record<string, unknown>): Promise<ToolResult> {
    const parsed = validateOptionalArgs(args, ["name", "branch", "from", "directory"] as const);
    if ("error" in parsed) return fail(parsed.error);
    const create = this.openCodeCtx.worktree?.create;
    const projectID = this.projectID();
    if (typeof create !== "function" || !projectID) return fail("worktree_create is unavailable in this OpenCode host.");
    const input: { projectID: string; name?: string; branch?: string; from?: string; directory?: string } = { projectID };
    for (const field of ["name", "branch", "from", "directory"] as const) {
      const raw = parsed.value[field];
      if (raw === undefined) continue;
      const validated = validateStringArg(raw, field);
      if ("error" in validated) return fail(validated.error);
      if (field === "directory") {
        const resolved = expandDirectory(validated.value, cap.cwd);
        if (isSensitiveResource(resolved) || isSensitiveResource(canonicalizeDirectory(resolved))) {
          return fail(`Refused sensitive path "${field}".`);
        }
        input.directory = resolved;
        continue;
      }
      if (field === "from") {
        const resolved = expandDirectory(validated.value, cap.cwd);
        if (isSensitiveResource(resolved)) return fail(`Refused sensitive path "${field}".`);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(resolved);
        } catch {
          return fail(
            `Parameter "from" must be an existing source directory ("${resolved}" does not exist). Pass "branch" to select a starting ref (branch, tag, or commit).`,
          );
        }
        if (!stat.isDirectory()) {
          return fail(
            `Parameter "from" must be an existing source directory ("${resolved}" is not a directory). Pass "branch" to select a starting ref (branch, tag, or commit).`,
          );
        }
        if (isSensitiveResource(canonicalizeDirectory(resolved))) return fail(`Refused sensitive path "${field}".`);
        input.from = resolved;
        continue;
      }
      input[field] = validated.value;
    }
    const result = await create.call(this.openCodeCtx.worktree, input);
    const directory = result && typeof result === "object" ? (result as { directory?: unknown }).directory : undefined;
    if (typeof directory !== "string" || !directory.trim()) {
      return fail("worktree_create returned no directory.");
    }
    return ok({ directory: scrubSecrets(directory.trim()) });
  }

  private async callRemove(cap: WorktreeSessionCapability, args: Record<string, unknown>): Promise<ToolResult> {
    const parsed = validateOptionalArgs(args, ["directory", "force"] as const);
    if ("error" in parsed) return fail(parsed.error);
    const directoryArg = validateStringArg(parsed.value.directory, "directory");
    if ("error" in directoryArg) return fail(directoryArg.error);
    const forceRaw = parsed.value.force;
    if (forceRaw !== undefined && typeof forceRaw !== "boolean") return fail('Parameter "force" must be a boolean.');
    const force = forceRaw === true;
    const projectID = this.projectID();
    const worktree = this.openCodeCtx.worktree;
    const permissionAssert = this.openCodeCtx.permission?.assert;
    if (
      !projectID ||
      typeof worktree?.list !== "function" ||
      typeof worktree?.remove !== "function" ||
      typeof permissionAssert !== "function"
    ) {
      return fail("worktree_remove is unavailable in this OpenCode host.");
    }

    const target = canonicalizeDirectory(expandDirectory(directoryArg.value, cap.cwd));
    let recorded = normalizeRecordedWorktrees(await worktree.list.call(worktree, { projectID }));
    let match = recorded.find((entry) => pathKey(canonicalizeDirectory(entry.directory)) === pathKey(target));
    if (!match && typeof worktree.refresh === "function") {
      try {
        await worktree.refresh.call(worktree, { projectID });
        recorded = normalizeRecordedWorktrees(await worktree.list.call(worktree, { projectID }));
        match = recorded.find((entry) => pathKey(canonicalizeDirectory(entry.directory)) === pathKey(target));
      } catch {
        // Keep the recorded-worktree gate intact if refresh fails.
      }
    }
    if (!match) {
      return fail(
        `Refused to remove "${scrubSecrets(target)}": it is not a recorded OpenCode worktree for this project. Call ${WORKTREE_TOOL_LIST} to list recorded worktrees.`,
      );
    }
    const matchedDirectory = canonicalizeDirectory(match.directory);
    const canonicalCwd = canonicalizeDirectory(cap.cwd);
    if (pathKey(matchedDirectory) === pathKey(canonicalCwd) || isPathInsideRoot(pathKey(matchedDirectory), pathKey(canonicalCwd))) {
      return fail(
        `Refused to remove "${scrubSecrets(matchedDirectory)}" because this session works inside it. Move the session out first with ${WORKTREE_TOOL_SESSION_MOVE}, then remove the worktree in a later turn.`,
      );
    }

    try {
      await permissionAssert.call(this.openCodeCtx.permission, {
        sessionID: cap.sessionID,
        agent: this.getSessionAgent(cap.sessionID),
        action: "edit",
        resources: [matchedDirectory],
        metadata: { tool: WORKTREE_TOOL_REMOVE, directory: matchedDirectory, force },
      });
    } catch (error) {
      return fail(
        `worktree_remove was not approved (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    try {
      await worktree.remove.call(worktree, { projectID, directory: match.directory, force });
    } catch (error) {
      const worktreeError = extractWorktreeError(error);
      if (!force && worktreeError?.forceRequired) {
        return fail(
          `Cannot remove worktree "${scrubSecrets(matchedDirectory)}" without force (forceRequired: true): ${worktreeError.message} Ask the user before retrying ${WORKTREE_TOOL_REMOVE} with force: true.`,
        );
      }
      if (worktreeError) {
        return fail(`Failed to remove worktree "${scrubSecrets(matchedDirectory)}": ${worktreeError.message}`);
      }
      const message = error instanceof Error && error.message.trim() ? error.message.trim() : String(error);
      return fail(`Failed to remove worktree "${scrubSecrets(matchedDirectory)}": ${message}`);
    }
    return ok({ removed: true, directory: scrubSecrets(matchedDirectory), force });
  }

  private async callSessionMove(cap: WorktreeSessionCapability, args: Record<string, unknown>): Promise<ToolResult> {
    const parsed = validateOptionalArgs(args, ["directory"] as const);
    if ("error" in parsed) return fail(parsed.error);
    const directoryArg = validateStringArg(parsed.value.directory, "directory");
    if ("error" in directoryArg) return fail(directoryArg.error);
    const move = this.openCodeCtx.session?.move;
    if (typeof move !== "function") return fail("session_move is unavailable in this OpenCode host.");

    const resolved = expandDirectory(directoryArg.value, cap.cwd);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return fail(`Directory "${scrubSecrets(resolved)}" does not exist.`);
    }
    if (!stat.isDirectory()) return fail(`Path "${scrubSecrets(resolved)}" is not a directory.`);
    const canonical = canonicalizeDirectory(resolved);
    if (isSensitiveResource(resolved) || isSensitiveResource(canonical)) {
      return fail(`Refused sensitive destination "${scrubSecrets(resolved)}".`);
    }

    await move.call(this.openCodeCtx.session, { sessionID: cap.sessionID, directory: canonical, delivery: "queue" });
    return ok({
      sessionID: cap.sessionID,
      directory: scrubSecrets(canonical),
      applied: "after_turn",
      note: SESSION_MOVE_NOTE,
    });
  }
}
