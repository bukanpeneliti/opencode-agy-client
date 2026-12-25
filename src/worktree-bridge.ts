import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { AcpHttpMcpServer } from "./code-mode-config.js";
import {
  LoopbackMcpHttpServer,
  assertCapabilityActive,
  canonicalizePathAsync,
  dispatchMcpRpc,
  mcpObjectSchema,
  mcpTextResult,
  normalizePathKey,
  readToolArguments,
  revokeSessionCapability,
  validateMcpArgumentKeys,
  validateMcpStringArg,
  validateOptionalBooleanArg,
  type McpSessionCapability,
  type McpTextToolResult,
} from "./mcp-http.js";
import { isPathInsideRoot, isSensitiveRelativePath, isSensitiveResource, scrubSecrets } from "./security.mjs";

export const WORKTREE_TOOL_LIST = "worktree_list";
export const WORKTREE_TOOL_CREATE = "worktree_create";
export const WORKTREE_TOOL_REMOVE = "worktree_remove";
export const WORKTREE_TOOL_SESSION_MOVE = "session_move";

const WORKTREE_MCP_SERVER_NAME = "opencode-worktree";
const FORCE_REQUIRED_MESSAGE_RE = /uncommitted|untracked|modified|dirty|contains modified|working tree/i;
const SESSION_MOVE_NOTE = "Session move is queued and takes effect after this turn completes. End this turn without running destination-dependent edits or commands so the next turn starts in the destination directory.";

export const isOpenCodeWorktreeToolName = (name: string): boolean =>
  /^(?:mcp_)?opencode[-_]worktree(?:_[0-9a-f]{8})?(?:_(?:(?:worktree_)?(?:list|create|remove)|session_move))?$/i.test(name.trim());

export type OpenCodeWorktreeHostContext = Partial<Pick<Plugin.Context, "worktree" | "session" | "permission">> & {
  readonly projectID?: string;
};

interface RecordedWorktree {
  readonly name?: string;
  readonly directory: string;
  readonly branch?: string;
  readonly strategy?: string;
}

interface WorktreeSessionCapability extends McpSessionCapability { cwd: string; }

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

export function normalizeRecordedWorktrees(raw: unknown): RecordedWorktree[] {
  if (!Array.isArray(raw)) return [];
  const out: RecordedWorktree[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const directory = typeof rec.directory === "string" ? rec.directory.trim() : "";
    if (!directory) continue;
    const opt = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const name = opt(rec.name), branch = opt(rec.branch), strategy = opt(rec.strategy);
    out.push({ ...(name ? { name } : {}), directory, ...(branch ? { branch } : {}), ...(strategy ? { strategy } : {}) });
  }
  return out;
}

function extractWorktreeError(error: unknown, seen = new Set<unknown>()): { readonly message: string; readonly forceRequired: boolean } | undefined {
  if (!error || typeof error !== "object" || seen.has(error)) return undefined;
  seen.add(error);
  const rec = error as Record<string, unknown>;
  const data = rec.data && typeof rec.data === "object" && !Array.isArray(rec.data) ? (rec.data as Record<string, unknown>) : undefined;
  const tag = `${typeof rec._tag === "string" ? rec._tag : ""} ${typeof rec.name === "string" ? rec.name : ""}`;
  const isWt = /worktree/i.test(tag);
  const ownMsg = typeof rec.message === "string" ? rec.message.trim() : "";
  if (data && (isWt || typeof data.forceRequired === "boolean")) {
    const msg = typeof data.message === "string" && data.message.trim() ? data.message.trim() : ownMsg;
    return { message: msg || "Worktree operation failed.", forceRequired: data.forceRequired === true || FORCE_REQUIRED_MESSAGE_RE.test(msg) };
  }
  if (typeof rec.forceRequired === "boolean" || isWt) {
    return { message: ownMsg || "Worktree operation failed.", forceRequired: rec.forceRequired === true || FORCE_REQUIRED_MESSAGE_RE.test(ownMsg) };
  }
  const nested: unknown[] = [...["cause", "error", "failure", "reason"].map((k) => rec[k]), ...(Array.isArray(rec.reasons) ? rec.reasons : []), ...Object.getOwnPropertySymbols(error).map((s) => (rec as Record<symbol, unknown>)[s])];
  for (const cand of nested) { const found = extractWorktreeError(cand, seen); if (found) return found; }
  return ownMsg && FORCE_REQUIRED_MESSAGE_RE.test(ownMsg) ? { message: ownMsg, forceRequired: true } : undefined;
}

function describeWorktreeRemoveFailure(message: string): string {
  const lower = message.toLowerCase();
  if (/does not exist|no such|not found|enoent|missing/.test(lower)) {
    return "the worktree directory no longer exists. Call worktree_list to list recorded worktrees";
  }
  if (/not a recorded|not registered|not.*recorded|unknown worktree/.test(lower)) {
    return "it is not a recorded OpenCode worktree for this project. Call worktree_list to list recorded worktrees";
  }
  if (/strategy/.test(lower)) {
    return "the worktree removal strategy is unavailable. Call worktree_list to list recorded worktrees";
  }
  if (/modified|untracked|uncommitted|dirty|working tree/.test(lower)) {
    return "the worktree has modified or untracked files";
  }
  return "removal failed. Call worktree_list to list recorded worktrees and verify the directory before retrying";
}

const fail = (error: string): McpTextToolResult => mcpTextResult(scrubSecrets(error), true);
const scrubVal = (v: unknown): unknown =>
  typeof v === "string" ? scrubSecrets(v) : Array.isArray(v) ? v.map(scrubVal) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, e]) => [k, scrubVal(e)])) : v;
const ok = (value: unknown): McpTextToolResult => mcpTextResult(JSON.stringify(scrubVal(value), null, 2));
const expandDir = (raw: string, cwd: string) =>
  raw === "~" ? os.homedir() : raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(os.homedir(), raw.slice(2)) : path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);

export class WorktreeBridgeHost {
  private enabled: boolean;
  private readonly server: LoopbackMcpHttpServer<WorktreeSessionCapability>;
  private readonly activeRemovals = new Set<string>();
  private readonly refreshInFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly openCodeCtx: OpenCodeWorktreeHostContext,
    private readonly getSessionAgent: (sessionID: string) => string | undefined,
    options?: { readonly enabled?: boolean },
  ) {
    this.enabled = options?.enabled !== false;
    this.server = new LoopbackMcpHttpServer<WorktreeSessionCapability>({
      label: WORKTREE_MCP_SERVER_NAME,
      maxBodyBytes: 1024 * 1024,
      formatError: (err) => scrubSecrets(err instanceof Error ? err.message : String(err)),
      onRpc: (cap, message) =>
        dispatchMcpRpc({
          serverName: WORKTREE_MCP_SERVER_NAME,
          message,
          getInstructions: () => buildOpenCodeWorktreeInstructionBlock(this.getAvailableToolNames())?.replace(`\`${WORKTREE_TOOL_SESSION_MOVE}\``, WORKTREE_TOOL_SESSION_MOVE) ?? "OpenCode worktree control.",
          listTools: () => this.listTools(),
          callTool: async (toolName, rawArgs) => {
            const args = readToolArguments(rawArgs);
            if (!args) return fail("Tool arguments must be a JSON object.");
            this.assertCapabilityActive(cap);
            return this.callTool(cap, toolName, args);
          },
        }),
    });
  }

  private projectID(): string {
    return typeof this.openCodeCtx.projectID === "string" ? this.openCodeCtx.projectID.trim() : "";
  }

  getAvailableToolNames(): string[] {
    const out: string[] = [];
    const wt = this.openCodeCtx.worktree;
    if (this.projectID()) {
      if (typeof wt?.list === "function") out.push(WORKTREE_TOOL_LIST);
      if (typeof wt?.create === "function") out.push(WORKTREE_TOOL_CREATE);
      if (typeof wt?.list === "function" && typeof wt?.remove === "function" && typeof this.openCodeCtx.permission?.assert === "function") {
        out.push(WORKTREE_TOOL_REMOVE);
      }
    }
    if (typeof this.openCodeCtx.session?.move === "function") out.push(WORKTREE_TOOL_SESSION_MOVE);
    return out;
  }

  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.enabled || this.getAvailableToolNames().length === 0) return undefined;
    const normalizedCwd = path.resolve(cwd);
    return this.server.issueSessionServer({
      sessionID,
      serverName: WORKTREE_MCP_SERVER_NAME,
      canReuse: (existing) => normalizePathKey(existing.cwd) === normalizePathKey(normalizedCwd),
      create: (base) => ({ ...base, cwd: normalizedCwd }),
      returnUndefinedOnDisposed: true,
    });
  }

  async revokeSession(sessionID: string): Promise<void> { revokeSessionCapability(this.server, sessionID); }

  private assertCapabilityActive(cap: WorktreeSessionCapability): void {
    assertCapabilityActive(this.server, cap, () => new Error("opencode-worktree host has been shut down"), () => new Error("opencode-worktree session access was revoked"));
  }

  getStatusInfo(): { readonly enabled: boolean; readonly tools: readonly string[]; readonly activeSessions: number } {
    return { enabled: this.enabled, tools: this.getAvailableToolNames(), activeSessions: this.server.capabilities.size };
  }

  async dispose(): Promise<void> {
    this.enabled = false;
    await this.server.dispose();
  }

  private listTools(): ReadonlyArray<Record<string, unknown>> {
    const schemas: Record<string, { readonly description: string; readonly inputSchema: Record<string, unknown>; readonly annotations: { readonly readOnlyHint: boolean; readonly destructiveHint: boolean; readonly idempotentHint: boolean; readonly openWorldHint: boolean } }> = {
      [WORKTREE_TOOL_LIST]: {
        description: "List recorded OpenCode Git worktrees for this project. Set refresh: true after manual git worktree changes.",
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        inputSchema: mcpObjectSchema({
          refresh: {
            type: "boolean",
            description: "When true, reconcile OpenCode's recorded worktree inventory from Git before listing.",
          },
        }),
      },
      [WORKTREE_TOOL_CREATE]: {
        description: "Create an OpenCode Git worktree for this project and return its directory. Leave directory omitted so OpenCode's worktree.directory setting applies.",
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        inputSchema: mcpObjectSchema({
          name: { type: "string", description: "Optional leaf directory name created under the worktree parent." },
          branch: { type: "string", description: "Optional existing Git starting ref (branch, tag, or commit). This selects the base commit and does not create a new branch name." },
          from: { type: "string", description: "Optional existing source checkout directory path (must already exist on disk; pass branch for a starting ref)." },
          directory: { type: "string", description: "Optional parent directory override for new worktrees. Omit it to use OpenCode's configured worktree.directory." },
        }),
      },
      [WORKTREE_TOOL_REMOVE]: {
        description: "Remove a recorded OpenCode worktree after an edit permission decision. Refuses unrecorded directories and the current session directory.",
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        inputSchema: mcpObjectSchema({
          directory: { type: "string", description: "Directory of a recorded worktree to remove." },
          force: { type: "boolean", description: "Remove even when the worktree has local changes." },
        }, ["directory"]),
      },
      [WORKTREE_TOOL_SESSION_MOVE]: {
        description: "Move this session to another directory. The move is queued and takes effect after the current turn completes.",
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        inputSchema: mcpObjectSchema({
          directory: { type: "string", description: "Destination directory. Relative paths and ~ resolve against the current session directory." },
        }, ["directory"]),
      },
    };
    return this.getAvailableToolNames().map((name) => ({ name, ...schemas[name] }));
  }

  private async callTool(cap: WorktreeSessionCapability, toolName: string, args: Record<string, unknown>): Promise<McpTextToolResult> {
    if (toolName === WORKTREE_TOOL_LIST) return this.callList(cap, args);
    if (toolName === WORKTREE_TOOL_CREATE) return this.callCreate(cap, args);
    if (toolName === WORKTREE_TOOL_REMOVE) return this.callRemove(cap, args);
    if (toolName === WORKTREE_TOOL_SESSION_MOVE) return this.callSessionMove(cap, args);
    return fail(`Unknown tool: ${toolName}. Available tools: ${this.getAvailableToolNames().join(", ") || "none"}.`);
  }

  private async validatePathArg(raw: unknown, field: string, cwd: string): Promise<{ readonly resolved: string; readonly canonical: string } | McpTextToolResult> {
    const v = validateMcpStringArg(raw, field);
    if ("error" in v) return fail(v.error);
    const resolved = expandDir(v.value, cwd);
    const canonical = await canonicalizePathAsync(resolved);
    if (isSensitiveResource(resolved) || isSensitiveResource(canonical)) return fail(`Refused sensitive path "${field}": "${scrubSecrets(resolved)}".`);
    return { resolved, canonical };
  }

  private async callList(cap: WorktreeSessionCapability, args: Record<string, unknown>): Promise<McpTextToolResult> {
    const parsed = validateMcpArgumentKeys(args, ["refresh"]);
    if ("error" in parsed) return fail(parsed.error);
    const refresh = validateOptionalBooleanArg(parsed.value.refresh, "refresh");
    if ("error" in refresh) return fail(refresh.error);
    const list = this.openCodeCtx.worktree?.list, projectID = this.projectID();
    if (typeof list !== "function" || !projectID) return fail("worktree_list is unavailable in this OpenCode host.");
    if (refresh.value === true && typeof this.openCodeCtx.worktree?.refresh === "function") {
      try {
        let pending = this.refreshInFlight.get(projectID);
        if (!pending) {
          const p: Promise<void> = Promise.resolve(this.openCodeCtx.worktree.refresh.call(this.openCodeCtx.worktree, { projectID }))
            .then(() => undefined)
            .finally(() => { if (this.refreshInFlight.get(projectID) === p) this.refreshInFlight.delete(projectID); });
          pending = p;
          this.refreshInFlight.set(projectID, p);
        }
        await pending;
      } catch (error) {
        return fail(`Failed to refresh OpenCode worktrees: ${extractWorktreeError(error)?.message ?? (error instanceof Error ? error.message : String(error))}`);
      }
    }
    const raw = await list.call(this.openCodeCtx.worktree, { projectID });
    this.assertCapabilityActive(cap);
    return ok({ worktrees: normalizeRecordedWorktrees(raw) });
  }

  private async callCreate(cap: WorktreeSessionCapability, args: Record<string, unknown>): Promise<McpTextToolResult> {
    const parsed = validateMcpArgumentKeys(args, ["name", "branch", "from", "directory"]);
    if ("error" in parsed) return fail(parsed.error);
    const create = this.openCodeCtx.worktree?.create, projectID = this.projectID();
    if (typeof create !== "function" || !projectID) return fail("worktree_create is unavailable in this OpenCode host.");
    const input: { projectID: string; name?: string; branch?: string; from?: string; directory?: string } = { projectID };
    for (const field of ["name", "branch", "from", "directory"] as const) {
      const raw = parsed.value[field];
      if (raw === undefined) continue;
      if (field === "name") {
        const v = validateMcpStringArg(raw, field);
        if ("error" in v) return fail(v.error);
        const name = v.value;
        if (name === "." || name === ".." || /[/\\:]/.test(name) || isSensitiveRelativePath(name, { blockGitDir: true, blockColonSegments: true })) {
          return fail('Parameter "name" must be a single non-sensitive leaf folder name.');
        }
        input.name = name;
        continue;
      }
      if (field === "branch") {
        const v = validateMcpStringArg(raw, field);
        if ("error" in v) return fail(v.error);
        input.branch = v.value;
        continue;
      }
      const checked = await this.validatePathArg(raw, field, cap.cwd);
      if ("content" in checked) return checked;
      if (field === "from") {
        let stat: fs.Stats | undefined;
        try { stat = await fs.promises.stat(checked.resolved); } catch {}
        if (!stat?.isDirectory()) {
          return fail(`Parameter "from" must be an existing source directory ("${checked.resolved}" ${stat ? "is not a directory" : "does not exist"}). Pass "branch" to select a starting ref (branch, tag, or commit).`);
        }
      }
      input[field] = checked.resolved;
    }
    const result = await create.call(this.openCodeCtx.worktree, input);
    this.assertCapabilityActive(cap);
    const directory = result && typeof result === "object" ? (result as { directory?: unknown }).directory : undefined;
    return typeof directory === "string" && directory.trim() ? ok({ directory: scrubSecrets(directory.trim()) }) : fail("worktree_create returned no directory.");
  }

  private async callRemove(cap: WorktreeSessionCapability, args: Record<string, unknown>): Promise<McpTextToolResult> {
    const parsed = validateMcpArgumentKeys(args, ["directory", "force"]);
    if ("error" in parsed) return fail(parsed.error);
    const dirArg = validateMcpStringArg(parsed.value.directory, "directory");
    if ("error" in dirArg) return fail(dirArg.error);
    const forceArg = validateOptionalBooleanArg(parsed.value.force, "force");
    if ("error" in forceArg) return fail(forceArg.error);
    const force = forceArg.value === true, projectID = this.projectID(), wt = this.openCodeCtx.worktree, perm = this.openCodeCtx.permission?.assert;
    if (!projectID || typeof wt?.list !== "function" || typeof wt?.remove !== "function" || typeof perm !== "function") {
      return fail("worktree_remove is unavailable in this OpenCode host.");
    }

    const canonicalCache = new Map<string, Promise<string>>();
    const canonicalizeCached = (value: string): Promise<string> => {
      const key = normalizePathKey(value);
      let pending = canonicalCache.get(key);
      if (!pending) {
        pending = canonicalizePathAsync(value);
        canonicalCache.set(key, pending);
      }
      return pending;
    };
    const target = await canonicalizeCached(expandDir(dirArg.value, cap.cwd));
    if (isSensitiveResource(target)) return fail(`Refused sensitive path "directory": "${scrubSecrets(target)}".`);
    const targetKey = normalizePathKey(target);
    const findMatch = async (raw: unknown): Promise<RecordedWorktree | undefined> => {
      const entries = normalizeRecordedWorktrees(raw);
      const lexicalMatches = entries.filter((e) => normalizePathKey(e.directory) === targetKey);
      const canonicalHit = async (list: readonly RecordedWorktree[]): Promise<RecordedWorktree | undefined> =>
        (await Promise.all(list.map(async (e) => (normalizePathKey(await canonicalizeCached(e.directory)) === targetKey ? e : undefined)))).find((e) => e !== undefined);
      const lexicalHit = await canonicalHit(lexicalMatches);
      if (lexicalHit) return lexicalHit;
      return canonicalHit(entries.filter((e) => normalizePathKey(e.directory) !== targetKey));
    };
    let match = await findMatch(await wt.list.call(wt, { projectID }));
    if (!match && typeof wt.refresh === "function") {
      try {
        await wt.refresh.call(wt, { projectID });
        match = await findMatch(await wt.list.call(wt, { projectID }));
      } catch {}
    }
    this.assertCapabilityActive(cap);
    if (!match) return fail(`Refused to remove "${scrubSecrets(target)}": it is not a recorded OpenCode worktree for this project. Call ${WORKTREE_TOOL_LIST} to list recorded worktrees.`);

    const matchedDir = await canonicalizeCached(match.directory), canonicalCwd = await canonicalizeCached(cap.cwd);
    if (normalizePathKey(matchedDir) === normalizePathKey(canonicalCwd) || isPathInsideRoot(normalizePathKey(matchedDir), normalizePathKey(canonicalCwd))) {
      return fail(`Refused to remove "${scrubSecrets(matchedDir)}" because this session works inside it. Move the session out first with ${WORKTREE_TOOL_SESSION_MOVE}, then remove the worktree in a later turn.`);
    }
    const removalKey = normalizePathKey(matchedDir);
    if (this.activeRemovals.has(removalKey)) {
      return fail(`Worktree "${scrubSecrets(matchedDir)}" is already being removed.`);
    }
    this.activeRemovals.add(removalKey);
    try {
      try {
        const agent = this.getSessionAgent(cap.sessionID);
        await perm.call(this.openCodeCtx.permission, { sessionID: cap.sessionID, ...(agent !== undefined ? { agent } : {}), action: "edit", resources: [matchedDir], metadata: { tool: WORKTREE_TOOL_REMOVE, directory: matchedDir, force } });
      } catch (error) {
        return fail(`worktree_remove was not approved (${error instanceof Error ? error.message : String(error)}).`);
      }
      this.assertCapabilityActive(cap);
      const stillRecorded = await findMatch(await wt.list.call(wt, { projectID }));
      this.assertCapabilityActive(cap);
      if (!stillRecorded) {
        return fail(`Refused to remove "${scrubSecrets(matchedDir)}": it is no longer a recorded OpenCode worktree for this project. Call ${WORKTREE_TOOL_LIST} to list recorded worktrees.`);
      }
      try {
        await wt.remove.call(wt, { projectID, directory: stillRecorded.directory, force });
      } catch (error) {
        this.assertCapabilityActive(cap);
        const we = extractWorktreeError(error);
        if (!force && we?.forceRequired) {
          return fail(`Cannot remove worktree "${scrubSecrets(matchedDir)}" without force (forceRequired: true): ${we.message} Ask the user before retrying ${WORKTREE_TOOL_REMOVE} with force: true.`);
        }
        const rawMessage = we?.message ?? (error instanceof Error && error.message.trim() ? error.message.trim() : String(error));
        return fail(`Failed to remove worktree "${scrubSecrets(matchedDir)}": ${describeWorktreeRemoveFailure(rawMessage)}.`);
      }
      this.assertCapabilityActive(cap);
      return ok({ removed: true, directory: scrubSecrets(matchedDir), force });
    } finally {
      this.activeRemovals.delete(removalKey);
    }
  }

  private async callSessionMove(cap: WorktreeSessionCapability, args: Record<string, unknown>): Promise<McpTextToolResult> {
    const parsed = validateMcpArgumentKeys(args, ["directory"]);
    if ("error" in parsed) return fail(parsed.error);
    const dirArg = validateMcpStringArg(parsed.value.directory, "directory");
    if ("error" in dirArg) return fail(dirArg.error);
    const move = this.openCodeCtx.session?.move;
    if (typeof move !== "function") return fail("session_move is unavailable in this OpenCode host.");
    const resolved = expandDir(dirArg.value, cap.cwd);
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(resolved); } catch { return fail(`Directory "${scrubSecrets(resolved)}" does not exist.`); }
    if (!stat.isDirectory()) return fail(`Path "${scrubSecrets(resolved)}" is not a directory.`);
    const canonical = await canonicalizePathAsync(resolved);
    if (isSensitiveResource(resolved) || isSensitiveResource(canonical)) return fail(`Refused sensitive destination "${scrubSecrets(resolved)}".`);
    const session = await this.openCodeCtx.session?.get?.({ sessionID: cap.sessionID }).catch(() => undefined);
    this.assertCapabilityActive(cap);
    if (session?.location?.workspaceID !== undefined) return fail("Cannot move a workspace-managed session to another directory.");
    const resolvedDir = canonical;
    const canonicalCwd = await canonicalizePathAsync(cap.cwd);
    if (!isPathInsideRoot(canonicalCwd, resolvedDir)) {
      let insideRecordedWorktree = false;
      const wt = this.openCodeCtx.worktree, projectID = this.projectID();
      if (typeof wt?.list === "function" && projectID) {
        const recorded = await wt.list.call(wt, { projectID }).catch(() => undefined);
        this.assertCapabilityActive(cap);
        const entries = normalizeRecordedWorktrees(recorded);
        const resolvedKey = normalizePathKey(resolvedDir);
        const canonicalInside = async (list: readonly RecordedWorktree[]): Promise<boolean> =>
          (await Promise.all(list.map(async (entry) => isPathInsideRoot(await canonicalizePathAsync(entry.directory), resolvedDir)))).some(Boolean);
        const lexicalInside = entries.filter((entry) => isPathInsideRoot(normalizePathKey(entry.directory), resolvedKey));
        insideRecordedWorktree = await canonicalInside(lexicalInside);
        if (!insideRecordedWorktree) {
          insideRecordedWorktree = await canonicalInside(entries.filter((entry) => !isPathInsideRoot(normalizePathKey(entry.directory), resolvedKey)));
        }
      }
      if (!insideRecordedWorktree && typeof this.openCodeCtx.permission?.assert === "function") {
        try {
          await this.openCodeCtx.permission.assert({ sessionID: cap.sessionID, action: "external_directory", resources: [resolvedDir] });
        } catch (error) {
          return fail(`session_move to "${scrubSecrets(resolvedDir)}" was not approved (${error instanceof Error ? error.message : String(error)}).`);
        }
        this.assertCapabilityActive(cap);
      }
    }
    await move.call(this.openCodeCtx.session, { sessionID: cap.sessionID, directory: canonical, delivery: "queue" });
    this.assertCapabilityActive(cap);
    return ok({ sessionID: cap.sessionID, directory: scrubSecrets(canonical), applied: "after_turn", note: SESSION_MOVE_NOTE });
  }
}
