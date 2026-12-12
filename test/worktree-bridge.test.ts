import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgySessionBridge, deriveToolTitle, normalizeToolDisplayName } from "../src/session-bridge.js";
import { isBlockedSubagentName } from "../src/subagent-broker.js";
import {
  WorktreeBridgeHost,
  buildOpenCodeWorktreeInstructionBlock,
  isOpenCodeWorktreeToolName,
  type OpenCodeWorktreeHostContext,
} from "../src/worktree-bridge.js";

const PACKAGE_VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

async function callMcpRpc(url: string, token: string, method: string, params?: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

function tokenOf(server: { headers: readonly { readonly name: string; readonly value: string }[] }): string {
  return server.headers[0]!.value.replace(/^Bearer /, "");
}

async function callTool(
  server: { readonly url: string; readonly headers: readonly { readonly name: string; readonly value: string }[] },
  name: string,
  args?: unknown,
) {
  const res = await callMcpRpc(server.url, tokenOf(server), "tools/call", { name, ...(args === undefined ? {} : { arguments: args }) });
  expect(res.status).toBe(200);
  return res.body.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
}

describe("opencode-worktree tool names and instructions", () => {
  test("isOpenCodeWorktreeToolName matches ACP and MCP names only", () => {
    for (const name of [
      "opencode-worktree",
      "mcp_opencode-worktree",
      "mcp_opencode-worktree_worktree_list",
      "mcp_opencode-worktree_worktree_create",
      "mcp_opencode-worktree_worktree_remove",
      "mcp_opencode-worktree_session_move",
      "opencode_worktree_session_move",
    ]) {
      expect(isOpenCodeWorktreeToolName(name)).toBe(true);
    }
    for (const name of ["opencode-skill", "mcp_opencode-skill_load", "opencode-worktree_other", "worktree_list"]) {
      expect(isOpenCodeWorktreeToolName(name)).toBe(false);
    }
  });

  test("buildOpenCodeWorktreeInstructionBlock lists only available tools and notes queued moves", () => {
    expect(buildOpenCodeWorktreeInstructionBlock([])).toBeUndefined();

    const listOnly = buildOpenCodeWorktreeInstructionBlock(["worktree_list"]);
    expect(listOnly).toContain("[OpenCode worktrees]");
    expect(listOnly).toContain("worktree_list");
    expect(listOnly).not.toContain("session_move");

    const full = buildOpenCodeWorktreeInstructionBlock(["worktree_list", "worktree_create", "worktree_remove", "session_move"]);
    expect(full).toContain("worktree_create");
    expect(full).toContain("session_move");
    expect(full).toContain("after the current turn completes");

    const withCreate = buildOpenCodeWorktreeInstructionBlock(["worktree_list", "worktree_create"]);
    expect(withCreate).toContain("worktree.directory");
    expect(withCreate).toMatch(/omit/i);

    const withoutCreate = buildOpenCodeWorktreeInstructionBlock(["worktree_list"]);
    expect(withoutCreate).not.toContain("worktree.directory");
  });
});

describe("WorktreeBridgeHost loopback HTTP MCP server", () => {
  test("advertises only host-supported tools, returns undefined without APIs, and serves initialize", async () => {
    await withTempDir("agy-worktree-host-", async (root) => {
      const listOnly: OpenCodeWorktreeHostContext = {
        projectID: "proj_1",
        worktree: { list: async () => [] },
      };
      const host = new WorktreeBridgeHost(listOnly, () => "build");
      try {
        const server = await host.buildMcpServer("ses_list", root);
        expect(server).toBeDefined();
        expect(server!.name).toBe("opencode-worktree");

        const init = await callMcpRpc(server!.url, tokenOf(server!), "initialize", { protocolVersion: "2025-06-18" });
        expect(init.status).toBe(200);
        expect(init.body.result.serverInfo).toEqual({ name: "opencode-worktree", version: PACKAGE_VERSION });
        expect(init.body.result.instructions).toContain("opencode-worktree");
        expect(init.body.result.instructions).toContain("worktree_list");
        expect(init.body.result.instructions).not.toContain("worktree_create");

        const listRes = await callMcpRpc(server!.url, tokenOf(server!), "tools/list");
        expect(listRes.body.result.tools.map((t: any) => t.name)).toEqual(["worktree_list"]);
        expect(listRes.body.result.tools[0].inputSchema.additionalProperties).toBe(false);
      } finally {
        await host.dispose();
      }

      const emptyHost = new WorktreeBridgeHost({ projectID: "proj_1" }, () => undefined);
      try {
        expect(emptyHost.getAvailableToolNames()).toEqual([]);
        expect(await emptyHost.buildMcpServer("ses_none", root)).toBeUndefined();
      } finally {
        await emptyHost.dispose();
      }

      const disabledHost = new WorktreeBridgeHost({ projectID: "proj_1", worktree: { list: async () => [] } }, () => undefined, {
        enabled: false,
      });
      try {
        expect(await disabledHost.buildMcpServer("ses_off", root)).toBeUndefined();
        expect(disabledHost.getStatusInfo()).toEqual({
          enabled: false,
          tools: ["worktree_list"],
          activeSessions: 0,
        });
      } finally {
        await disabledHost.dispose();
      }

      const fullHost = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: {
            list: async () => [],
            create: async () => ({ directory: root }),
            remove: async () => {},
          },
          session: { move: async () => {} },
          permission: { assert: async () => {} },
        },
        () => "build",
      );
      try {
        expect(fullHost.getAvailableToolNames()).toEqual(["worktree_list", "worktree_create", "worktree_remove", "session_move"]);
        const server = await fullHost.buildMcpServer("ses_full", root);
        const listRes = await callMcpRpc(server!.url, tokenOf(server!), "tools/list");
        expect(listRes.body.result.tools.map((t: any) => t.name)).toEqual([
          "worktree_list",
          "worktree_create",
          "worktree_remove",
          "session_move",
        ]);
        const fullInit = await callMcpRpc(server!.url, tokenOf(server!), "initialize", { protocolVersion: "2025-06-18" });
        expect(fullInit.body.result.instructions).toContain("worktree_create");
        expect(fullInit.body.result.instructions).toContain("session_move is queued");
        expect(fullInit.body.result.instructions).toContain("worktree.directory");
        const sessionMove = listRes.body.result.tools.find((t: any) => t.name === "session_move");
        expect(sessionMove.inputSchema.required).toEqual(["directory"]);
        expect(sessionMove.inputSchema.additionalProperties).toBe(false);

        const createTool = listRes.body.result.tools.find((t: any) => t.name === "worktree_create");
        expect(createTool.description).toContain("worktree.directory");
        expect(createTool.description).toMatch(/omit/i);
        expect(createTool.inputSchema.properties.name.description).toContain("leaf");
        expect(createTool.inputSchema.properties.branch.description).toContain("starting ref");
        expect(createTool.inputSchema.properties.branch.description).toContain("does not create a new branch");
        expect(createTool.inputSchema.properties.from.description).toContain("source checkout directory");
        expect(createTool.inputSchema.properties.directory.description).toContain("parent directory override");
        expect(createTool.inputSchema.properties.directory.description).toContain("worktree.directory");
        expect(createTool.inputSchema.properties.directory.description).toMatch(/omit/i);
      } finally {
        await fullHost.dispose();
      }
    });
  });

  test("worktree_remove stays hidden without a permission API or list API", () => {
    const remove = async () => {};
    const list = async () => [];
    expect(new WorktreeBridgeHost({ projectID: "p", worktree: { list, remove } }, () => undefined).getAvailableToolNames()).toEqual([
      "worktree_list",
    ]);
    expect(new WorktreeBridgeHost({ projectID: "p", worktree: { remove }, permission: { assert: async () => {} } }, () => undefined).getAvailableToolNames()).toEqual(
      [],
    );
    expect(new WorktreeBridgeHost({ worktree: { list, remove }, permission: { assert: async () => {} } }, () => undefined).getAvailableToolNames()).toEqual(
      [],
    );
  });

  test("worktree_list normalizes array and { data } responses and rejects unexpected arguments", async () => {
    await withTempDir("agy-worktree-list-", async (root) => {
      const first = path.join(root, "wt-a");
      const second = path.join(root, "wt-b");
      let current: unknown = [{ directory: first }, { directory: second, strategy: "branch" }, { directory: "" }, null];
      const host = new WorktreeBridgeHost(
        { projectID: "proj_1", worktree: { list: async () => current } },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_list", root);
        const fromArray = await callTool(server!, "worktree_list", {});
        expect(fromArray.isError).toBeUndefined();
        expect(JSON.parse(fromArray.content[0].text)).toEqual({
          worktrees: [{ directory: first }, { directory: second, strategy: "branch" }],
        });

        const omitted = await callTool(server!, "worktree_list");
        expect(JSON.parse(omitted.content[0].text).worktrees.length).toBe(2);

        current = { data: [{ directory: first, strategy: "root" }] };
        const fromData = await callTool(server!, "worktree_list", {});
        expect(JSON.parse(fromData.content[0].text)).toEqual({ worktrees: [{ directory: first, strategy: "root" }] });

        const unexpected = await callTool(server!, "worktree_list", { projectID: "other" });
        expect(unexpected.isError).toBe(true);
        expect(unexpected.content[0].text).toContain("Unknown argument");

        const unknownTool = await callTool(server!, "worktree_move", {});
        expect(unknownTool.isError).toBe(true);
        expect(unknownTool.content[0].text).toContain("Unknown tool");
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_create validates arguments, rejects Git refs and missing source directories, and scrubs secrets", async () => {
    await withTempDir("agy-worktree-create-", async (root) => {
      const inputs: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: {
            list: async () => [],
            create: async (input: any) => {
              inputs.push(input);
              return { directory: `${input.directory ?? root} token=ghp_1234567890abcdef` };
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_create", root);
        const destination = path.join(root, "dest");
        const source = path.join(root, "source");
        fs.mkdirSync(destination);
        fs.mkdirSync(source);
        fs.mkdirSync(path.join(root, "src-wt"));
        fs.mkdirSync(path.join(root, ".ssh"));
        const created = await callTool(server!, "worktree_create", {
          name: "demo",
          branch: "feat/x",
          from: source,
          directory: destination,
        });
        expect(created.isError).toBeUndefined();
        expect(inputs[0]).toEqual({ projectID: "proj_1", name: "demo", branch: "feat/x", from: source, directory: destination });
        const createdPayload = JSON.parse(created.content[0].text);
        expect(createdPayload.directory).toBe(`${destination} token=[REDACTED]`);

        const relative = await callTool(server!, "worktree_create", { directory: "../dest-rel", from: "./src-wt" });
        expect(relative.isError).toBeUndefined();
        expect(inputs[1]).toEqual({
          projectID: "proj_1",
          directory: path.resolve(root, "..", "dest-rel"),
          from: path.resolve(root, "src-wt"),
        });

        const home = await callTool(server!, "worktree_create", { directory: "~", from: "~" });
        expect(home.isError).toBeUndefined();
        expect(inputs[2]).toEqual({ projectID: "proj_1", directory: os.homedir(), from: os.homedir() });

        const gitRef = await callTool(server!, "worktree_create", { from: "HEAD" });
        expect(gitRef.isError).toBe(true);
        expect(gitRef.content[0].text).toContain('"from"');
        expect(gitRef.content[0].text).toContain("branch");

        const missingSource = await callTool(server!, "worktree_create", { from: "missing-source-dir" });
        expect(missingSource.isError).toBe(true);
        expect(missingSource.content[0].text).toContain('"from"');
        expect(missingSource.content[0].text).toContain("branch");

        const controlChars = await callTool(server!, "worktree_create", { name: "bad\u0001name" });
        expect(controlChars.isError).toBe(true);
        expect(controlChars.content[0].text).toContain("control characters");

        const nonString = await callTool(server!, "worktree_create", { name: 7 });
        expect(nonString.isError).toBe(true);

        const unknownKey = await callTool(server!, "worktree_create", { path: destination });
        expect(unknownKey.isError).toBe(true);
        expect(unknownKey.content[0].text).toContain("Unknown argument");

        const sensitiveDirectory = await callTool(server!, "worktree_create", { directory: ".ssh" });
        expect(sensitiveDirectory.isError).toBe(true);
        expect(sensitiveDirectory.content[0].text).toContain("Refused sensitive path");

        const sensitiveFrom = await callTool(server!, "worktree_create", { from: ".ssh" });
        expect(sensitiveFrom.isError).toBe(true);
        expect(sensitiveFrom.content[0].text).toContain("Refused sensitive path");

        const sensitiveFromEnv = await callTool(server!, "worktree_create", { from: ".env" });
        expect(sensitiveFromEnv.isError).toBe(true);
        expect(sensitiveFromEnv.content[0].text).toContain("Refused sensitive path");
        expect(sensitiveFromEnv.content[0].text).not.toContain("does not exist");

        expect(inputs.length).toBe(3);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_remove enforces recorded worktrees, current-directory guard, and edit permission", async () => {
    await withTempDir("agy-worktree-remove-", async (root) => {
      const cwd = path.join(root, "current");
      const worktreeDir = path.join(root, "wt1");
      const junctionTarget = path.join(root, "wt-junction-target");
      const junctionLink = path.join(root, "wt-junction-link");
      const parentDir = root;
      fs.mkdirSync(cwd);
      fs.mkdirSync(worktreeDir);
      fs.mkdirSync(junctionTarget);
      fs.symlinkSync(junctionTarget, junctionLink, "junction");

      const permissionRequests: any[] = [];
      const removeCalls: any[] = [];
      let permissionOutcome: "allow" | "deny" = "allow";
      const recorded = [{ directory: worktreeDir }, { directory: junctionLink }, { directory: cwd }, { directory: parentDir }];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: {
            list: async () => recorded,
            remove: async (input: any) => {
              removeCalls.push(input);
            },
          },
          permission: {
            assert: async (request: any) => {
              permissionRequests.push(request);
              if (permissionOutcome === "deny") throw new Error("permission denied by test");
            },
          },
        },
        (sessionID) => (sessionID === "ses_remove" ? "build" : undefined),
      );
      try {
        const server = await host.buildMcpServer("ses_remove", cwd);

        const unrecorded = await callTool(server!, "worktree_remove", { directory: path.join(root, "not-recorded") });
        expect(unrecorded.isError).toBe(true);
        expect(unrecorded.content[0].text).toContain("not a recorded OpenCode worktree");
        expect(permissionRequests.length).toBe(0);
        expect(removeCalls.length).toBe(0);

        const current = await callTool(server!, "worktree_remove", { directory: cwd });
        expect(current.isError).toBe(true);
        expect(current.content[0].text).toContain("session_move");
        expect(permissionRequests.length).toBe(0);

        const parent = await callTool(server!, "worktree_remove", { directory: parentDir });
        expect(parent.isError).toBe(true);
        expect(parent.content[0].text).toContain("session_move");
        expect(permissionRequests.length).toBe(0);

        const badForce = await callTool(server!, "worktree_remove", { directory: worktreeDir, force: "yes" });
        expect(badForce.isError).toBe(true);
        expect(badForce.content[0].text).toContain('Parameter "force" must be a boolean');

        permissionOutcome = "deny";
        const denied = await callTool(server!, "worktree_remove", { directory: worktreeDir });
        expect(denied.isError).toBe(true);
        expect(denied.content[0].text).toContain("was not approved");
        expect(removeCalls.length).toBe(0);

        permissionOutcome = "allow";
        const allowed = await callTool(server!, "worktree_remove", { directory: path.relative(cwd, worktreeDir) });
        expect(allowed.isError).toBeUndefined();
        const canonicalWorktree = fs.realpathSync(worktreeDir);
        expect(permissionRequests.at(-1)).toEqual({
          sessionID: "ses_remove",
          agent: "build",
          action: "edit",
          resources: [canonicalWorktree],
          metadata: { tool: "worktree_remove", directory: canonicalWorktree, force: false },
        });
        expect(removeCalls).toEqual([{ projectID: "proj_1", directory: worktreeDir, force: false }]);
        expect(JSON.parse(allowed.content[0].text)).toEqual({ removed: true, directory: canonicalWorktree, force: false });

        const forced = await callTool(server!, "worktree_remove", { directory: worktreeDir, force: true });
        expect(forced.isError).toBeUndefined();
        expect(removeCalls[1]).toEqual({ projectID: "proj_1", directory: worktreeDir, force: true });

        const canonicalJunctionTarget = fs.realpathSync(junctionTarget);
        expect(fs.realpathSync(junctionLink)).toBe(canonicalJunctionTarget);
        expect(junctionLink).not.toBe(canonicalJunctionTarget);
        const linked = await callTool(server!, "worktree_remove", { directory: path.relative(cwd, junctionTarget), force: true });
        expect(linked.isError).toBeUndefined();
        expect(removeCalls[2]).toEqual({ projectID: "proj_1", directory: junctionLink, force: true });
        expect(permissionRequests.at(-1)?.resources).toEqual([canonicalJunctionTarget]);
      } finally {
        await host.dispose();
      }
    });
  });

  test("session_move is scoped to the capability session and queues the move", async () => {
    await withTempDir("agy-worktree-move-", async (root) => {
      const target = path.join(root, "target");
      const sensitive = path.join(root, ".ssh");
      fs.mkdirSync(target);
      fs.mkdirSync(sensitive);
      const file = path.join(root, "file.txt");
      fs.writeFileSync(file, "x", "utf8");

      const moveCalls: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: { list: async () => [] },
          session: {
            move: async (input: any) => {
              moveCalls.push(input);
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_move", root);

        const relative = await callTool(server!, "session_move", { directory: "target" });
        expect(relative.isError).toBeUndefined();
        const canonicalTarget = fs.realpathSync(target);
        expect(moveCalls[0]).toEqual({ sessionID: "ses_move", directory: canonicalTarget, delivery: "queue" });
        const payload = JSON.parse(relative.content[0].text);
        expect(payload).toEqual({
          sessionID: "ses_move",
          directory: canonicalTarget,
          applied: "after_turn",
          note: "Session move is queued and takes effect after this turn completes. End this turn without running destination-dependent edits or commands so the next turn starts in the destination directory.",
        });

        const absolute = await callTool(server!, "session_move", { directory: target });
        expect(absolute.isError).toBeUndefined();
        expect(moveCalls[1]).toEqual({ sessionID: "ses_move", directory: canonicalTarget, delivery: "queue" });

        const home = await callTool(server!, "session_move", { directory: "~" });
        expect(home.isError).toBeUndefined();
        expect(moveCalls[2]).toEqual({ sessionID: "ses_move", directory: fs.realpathSync(os.homedir()), delivery: "queue" });

        const missing = await callTool(server!, "session_move", { directory: "missing-dir" });
        expect(missing.isError).toBe(true);
        expect(missing.content[0].text).toContain("does not exist");

        const tildeMissing = await callTool(server!, "session_move", { directory: "~/agy-worktree-missing-dir-xyz" });
        expect(tildeMissing.isError).toBe(true);
        expect(tildeMissing.content[0].text).toContain(path.join(os.homedir(), "agy-worktree-missing-dir-xyz"));

        const notDirectory = await callTool(server!, "session_move", { directory: file });
        expect(notDirectory.isError).toBe(true);
        expect(notDirectory.content[0].text).toContain("is not a directory");

        const sensitivePath = await callTool(server!, "session_move", { directory: sensitive });
        expect(sensitivePath.isError).toBe(true);
        expect(sensitivePath.content[0].text).toContain("Refused sensitive destination");

        const extraSession = await callTool(server!, "session_move", { directory: target, sessionID: "ses_other" });
        expect(extraSession.isError).toBe(true);
        expect(extraSession.content[0].text).toContain("Unknown argument");

        expect(moveCalls.length).toBe(3);
      } finally {
        await host.dispose();
      }
    });
  });

  test("rotates tokens on cwd change, rejects bad Bearer tokens, and revokes on demand", async () => {
    await withTempDir("agy-worktree-token-", async (root) => {
      const other = path.join(root, "other");
      fs.mkdirSync(other);
      const host = new WorktreeBridgeHost(
        { projectID: "proj_1", worktree: { list: async () => [] } },
        () => "build",
      );
      try {
        const first = await host.buildMcpServer("ses_token", root);
        const second = await host.buildMcpServer("ses_token", root);
        expect(tokenOf(second!)).toBe(tokenOf(first!));

        const rotated = await host.buildMcpServer("ses_token", other);
        expect(tokenOf(rotated!)).not.toBe(tokenOf(first!));

        expect((await callMcpRpc(rotated!.url, "", "tools/list")).status).toBe(401);
        expect((await callMcpRpc(rotated!.url, "wrong-token", "tools/list")).status).toBe(401);
        expect((await callMcpRpc(rotated!.url, tokenOf(first!), "tools/list")).status).toBe(401);
        expect((await callMcpRpc(rotated!.url, tokenOf(rotated!), "tools/list")).status).toBe(200);

        await host.revokeSession("ses_token");
        expect((await callMcpRpc(rotated!.url, tokenOf(rotated!), "tools/list")).status).toBe(401);

        const reissued = await host.buildMcpServer("ses_token", other);
        expect(tokenOf(reissued!)).not.toBe(tokenOf(rotated!));

        await host.dispose();
        expect(await host.buildMcpServer("ses_token", other)).toBeUndefined();
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_list supports optional refresh reconciliation and validates refresh argument", async () => {
    await withTempDir("agy-worktree-refresh-list-", async (root) => {
      const initialDir = path.join(root, "wt-initial");
      const externalDir = path.join(root, "wt-external");
      let recorded = [{ directory: initialDir }];
      const refreshCalls: Array<{ projectID: string }> = [];
      let failRefresh = false;

      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_refresh",
          worktree: {
            list: async () => recorded,
            refresh: async (input) => {
              refreshCalls.push(input);
              if (failRefresh) {
                throw Object.assign(new Error("git worktree list failed"), {
                  _tag: "WorktreeError",
                  name: "WorktreeError",
                  data: { message: "git worktree list failed token=ghp_1234567890abcdef" },
                });
              }
              recorded = [{ directory: initialDir }, { directory: externalDir, strategy: "branch" }];
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_refresh_list", root);
        const listRes = await callMcpRpc(server!.url, tokenOf(server!), "tools/list");
        const listTool = listRes.body.result.tools.find((t: any) => t.name === "worktree_list");
        expect(listTool.inputSchema.properties.refresh).toEqual({
          type: "boolean",
          description: expect.stringContaining("reconcile"),
        });

        const before = await callTool(server!, "worktree_list", {});
        expect(JSON.parse(before.content[0].text)).toEqual({ worktrees: [{ directory: initialDir }] });
        expect(refreshCalls).toEqual([]);

        const badRefresh = await callTool(server!, "worktree_list", { refresh: "yes" });
        expect(badRefresh.isError).toBe(true);
        expect(badRefresh.content[0].text).toContain('Parameter "refresh" must be a boolean');

        const after = await callTool(server!, "worktree_list", { refresh: true });
        expect(after.isError).toBeUndefined();
        expect(refreshCalls).toEqual([{ projectID: "proj_refresh" }]);
        expect(JSON.parse(after.content[0].text)).toEqual({
          worktrees: [{ directory: initialDir }, { directory: externalDir, strategy: "branch" }],
        });

        failRefresh = true;
        const failed = await callTool(server!, "worktree_list", { refresh: true });
        expect(failed.isError).toBe(true);
        expect(failed.content[0].text).toContain("Failed to refresh OpenCode worktrees");
        expect(failed.content[0].text).toContain("token=[REDACTED]");
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_remove reconciles via refresh on lookup miss and surfaces WorktreeError.forceRequired cleanly", async () => {
    await withTempDir("agy-worktree-refresh-remove-", async (root) => {
      const cwd = path.join(root, "current");
      const externalWt = path.join(root, "wt-external");
      const dirtyWt = path.join(root, "wt-dirty");
      const unrecordedDir = path.join(root, "wt-unrecorded");
      for (const dir of [cwd, externalWt, dirtyWt, unrecordedDir]) fs.mkdirSync(dir);

      let recorded: Array<{ directory: string }> = [{ directory: dirtyWt }];
      const refreshCalls: Array<{ projectID: string }> = [];
      const permissionCalls: any[] = [];
      const removeCalls: any[] = [];
      let removeErrorMode:
        | "none"
        | "forceRequiredDirect"
        | "forceRequiredWrapped"
        | "forceRequiredFlat"
        | "forceRequiredGitMessage"
        | "genericWorktree" = "none";

      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_rem",
          worktree: {
            list: async () => recorded,
            refresh: async (input) => {
              refreshCalls.push(input);
              if (!recorded.some((entry) => entry.directory === externalWt)) {
                recorded = [...recorded, { directory: externalWt }];
              }
            },
            remove: async (input) => {
              removeCalls.push(input);
              if (removeErrorMode === "forceRequiredDirect") {
                throw Object.assign(new Error("WorktreeError"), {
                  _tag: "WorktreeError",
                  name: "WorktreeError",
                  data: {
                    message: "Worktree has uncommitted changes token=ghp_1234567890abcdef",
                    forceRequired: true,
                  },
                });
              }
              if (removeErrorMode === "forceRequiredWrapped") {
                const causeSym = Symbol.for("effect/Runtime/FiberFailure/Cause");
                const wrapped = new Error("FiberFailure");
                (wrapped as any)[causeSym] = {
                  _tag: "Fail",
                  error: {
                    _tag: "WorktreeError",
                    name: "WorktreeError",
                    data: { message: "Worktree has untracked files", forceRequired: true },
                  },
                };
                throw wrapped;
              }
              if (removeErrorMode === "forceRequiredFlat") {
                throw Object.assign(new Error("Worktree contains modified files"), {
                  _tag: "RemoveError",
                  forceRequired: true,
                });
              }
              if (removeErrorMode === "forceRequiredGitMessage") {
                throw new Error("fatal: 'wt-dirty' contains modified or untracked files, use --force to delete it");
              }
              if (removeErrorMode === "genericWorktree") {
                throw {
                  _tag: "WorktreeError",
                  name: "WorktreeError",
                  data: { message: "Git failed to prune worktree" },
                };
              }
            },
          },
          permission: {
            assert: async (req) => {
              permissionCalls.push(req);
            },
          },
        },
        () => "build",
      );

      try {
        const server = await host.buildMcpServer("ses_rem_refresh", cwd);

        // Lookup miss reconciles via refresh and still enforces edit permission
        const reconciled = await callTool(server!, "worktree_remove", { directory: externalWt });
        expect(reconciled.isError).toBeUndefined();
        expect(refreshCalls).toEqual([{ projectID: "proj_rem" }]);
        expect(permissionCalls).toHaveLength(1);
        expect(permissionCalls[0].action).toBe("edit");
        expect(removeCalls).toEqual([{ projectID: "proj_rem", directory: externalWt, force: false }]);

        // Still refuses unrecorded directory even after refresh
        const stillUnrecorded = await callTool(server!, "worktree_remove", { directory: unrecordedDir });
        expect(stillUnrecorded.isError).toBe(true);
        expect(stillUnrecorded.content[0].text).toContain("not a recorded OpenCode worktree");
        expect(permissionCalls).toHaveLength(1);
        expect(removeCalls).toHaveLength(1);

        // Direct WorktreeError with forceRequired: true returns actionable tool error (not JSON-RPC -32603)
        removeErrorMode = "forceRequiredDirect";
        const forceDirect = await callTool(server!, "worktree_remove", { directory: dirtyWt });
        expect(forceDirect.isError).toBe(true);
        expect(forceDirect.content[0].text).toContain("forceRequired: true");
        expect(forceDirect.content[0].text).toContain("force: true");
        expect(forceDirect.content[0].text).toContain("uncommitted changes");
        expect(forceDirect.content[0].text).toContain("token=[REDACTED]");

        // Effect FiberFailure-wrapped WorktreeError with forceRequired: true
        removeErrorMode = "forceRequiredWrapped";
        const forceWrapped = await callTool(server!, "worktree_remove", { directory: dirtyWt });
        expect(forceWrapped.isError).toBe(true);
        expect(forceWrapped.content[0].text).toContain("forceRequired: true");
        expect(forceWrapped.content[0].text).toContain("untracked files");

        // Flat Core error with top-level forceRequired: true
        removeErrorMode = "forceRequiredFlat";
        const forceFlat = await callTool(server!, "worktree_remove", { directory: dirtyWt });
        expect(forceFlat.isError).toBe(true);
        expect(forceFlat.content[0].text).toContain("forceRequired: true");
        expect(forceFlat.content[0].text).toContain("force: true");

        // Raw git dirty-worktree Error from SDK host.worktree.remove
        removeErrorMode = "forceRequiredGitMessage";
        const forceGitMsg = await callTool(server!, "worktree_remove", { directory: dirtyWt });
        expect(forceGitMsg.isError).toBe(true);
        expect(forceGitMsg.content[0].text).toContain("forceRequired: true");
        expect(forceGitMsg.content[0].text).toContain("contains modified or untracked files");

        // Generic WorktreeError without forceRequired
        removeErrorMode = "genericWorktree";
        const genericErr = await callTool(server!, "worktree_remove", { directory: dirtyWt, force: true });
        expect(genericErr.isError).toBe(true);
        expect(genericErr.content[0].text).toContain("Git failed to prune worktree");
        expect(genericErr.content[0].text).not.toContain("forceRequired: true");
      } finally {
        await host.dispose();
      }
    });
  });
});

describe("session-bridge worktree integration", () => {
  test("handleSessionMoved drops tracked entries outside defaultCwd and keeps inside entries", async () => {
    await withTempDir("agy-bridge-worktree-", async (root) => {
      const defaultCwd = path.join(root, "ws");
      const outside = path.join(root, "other");
      const inside = path.join(defaultCwd, "nested");
      for (const dir of [defaultCwd, outside, inside]) fs.mkdirSync(dir, { recursive: true });

      const ctx: any = {
        location: { directory: defaultCwd, project: { id: "proj_1" } },
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        permission: { assert: async () => {} },
        session: { get: async () => ({}), move: async () => {} },
        worktree: { list: async () => [] },
      };
      const bridge = new AgySessionBridge(ctx, defaultCwd, { disableHandover: true, codeMode: { enabled: false }, skills: false });
      try {
        (bridge as any).getOrCreateSession("ses_out");
        expect((bridge as any).sessions.has("ses_out")).toBe(true);
        await bridge.handleSessionMoved("ses_out", outside);
        expect((bridge as any).sessions.has("ses_out")).toBe(false);
        expect(bridge.getStatusSummary()).toContain("0 tracked,");

        (bridge as any).getOrCreateSession("ses_in");
        await bridge.handleSessionMoved("ses_in", inside);
        expect((bridge as any).sessions.has("ses_in")).toBe(true);
        expect((bridge as any).sessions.get("ses_in").cwd).toBe(inside);
        expect(bridge.getStatusSummary()).toMatch(/Worktrees\s+enabled/);
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("handlePermissionRequest maps opencode-worktree tools to actions and resources", async () => {
    await withTempDir("agy-bridge-worktree-perm-", async (root) => {
      const asserted: any[] = [];
      const ctx: any = {
        location: { directory: root, project: { id: "proj_1" } },
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        permission: {
          assert: async (request: any) => {
            asserted.push(request);
          },
        },
        session: { get: async () => ({}), move: async () => {} },
        worktree: { list: async () => [] },
      };
      const bridge = new AgySessionBridge(ctx, root, { disableHandover: true, codeMode: { enabled: false }, skills: false });
      try {
        const session = (bridge as any).getOrCreateSession("ses_perm");
        const ask = (tool: string, args: unknown) =>
          (bridge as any).handlePermissionRequest(session, {
            sessionId: "acp_1",
            toolCall: {
              toolCallId: `p-${tool}`,
              name: `mcp_opencode-worktree_${tool}`,
              title: "Run call_mcp_tool",
              rawInput: args,
            },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
          });

        await ask("worktree_list", {});
        await ask("worktree_create", { name: "feat-mcp" });
        await ask("worktree_create", {});
        await ask("worktree_remove", { directory: path.join(root, "..", "wt1") });
        await ask("session_move", { directory: "sub" });
        await ask("session_move", {});

        expect(asserted.map((request) => request.action)).toEqual([
          "read",
          "antigravity.opencode_worktree",
          "antigravity.opencode_worktree",
          "edit",
          "antigravity.opencode_session_move",
          "antigravity.opencode_session_move",
        ]);
        expect(asserted[0].resources).toEqual([root]);
        expect(asserted[1].resources).toEqual(["feat-mcp"]);
        expect(asserted[2].resources).toEqual([root]);
        expect(asserted[3].resources).toEqual([path.resolve(root, "..", "wt1")]);
        expect(asserted[4].resources).toEqual([path.resolve(root, "sub")]);
        expect(asserted[5].resources).toEqual([root]);
        expect(asserted[0].agent).toBe("build");
        for (const request of asserted) {
          expect("save" in request).toBe(false);
        }
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("normalizeToolDisplayName and deriveToolTitle cover all opencode-worktree tools", () => {
    expect(normalizeToolDisplayName("mcp_opencode-worktree_worktree_list")).toBe("worktree list");
    expect(normalizeToolDisplayName("mcp_opencode-worktree_worktree_create")).toBe("worktree create");
    expect(normalizeToolDisplayName("mcp_opencode-worktree_worktree_remove")).toBe("worktree remove");
    expect(normalizeToolDisplayName("mcp_opencode-worktree_session_move")).toBe("session move");

    const generic = (rawInput: unknown) =>
      deriveToolTitle({ sessionUpdate: "tool_call", title: "Run call_mcp_tool", rawInput } as any, "worktree list");
    expect(generic({})).toBe("List OpenCode worktrees");

    expect(
      deriveToolTitle({ sessionUpdate: "tool_call", title: "Run call_mcp_tool", rawInput: { name: "feat-mcp" } } as any, "worktree create"),
    ).toBe("Create worktree feat-mcp");
    expect(
      deriveToolTitle({ sessionUpdate: "tool_call", title: "Run call_mcp_tool", rawInput: { branch: "main" } } as any, "worktree create"),
    ).toBe("Create worktree main");
    expect(deriveToolTitle({ sessionUpdate: "tool_call", title: "Run call_mcp_tool", rawInput: {} } as any, "worktree create")).toBe(
      "Create worktree",
    );
    expect(
      deriveToolTitle(
        { sessionUpdate: "tool_call", title: "Run call_mcp_tool", rawInput: { directory: "C:\\repo\\wt1" } } as any,
        "worktree remove",
      ),
    ).toBe("Remove worktree C:\\repo\\wt1");
    expect(
      deriveToolTitle(
        { sessionUpdate: "tool_call", title: "Run call_mcp_tool", rawInput: { directory: "C:\\repo\\dest" } } as any,
        "session move",
      ),
    ).toBe("Move session to C:\\repo\\dest");
    expect(
      deriveToolTitle(
        { sessionUpdate: "tool_call", title: "Remove worktree C:\\repo\\wt1", rawInput: { directory: "C:\\repo\\wt1" } } as any,
        "worktree remove",
      ),
    ).toBe("Remove worktree C:\\repo\\wt1");
  });

  test("SubagentBroker blocks opencode-worktree tools and namespaces", () => {
    for (const name of [
      "mcp_opencode-worktree_worktree_list",
      "mcp_opencode-worktree_worktree_create",
      "mcp_opencode-worktree_worktree_remove",
      "mcp_opencode-worktree_session_move",
      "opencode-worktree:worktree_remove",
      "opencode-worktree/session_move",
      "opencode-worktree",
      "opencode_worktree",
    ]) {
      expect(isBlockedSubagentName(name)).toBe(true);
    }
    expect(isBlockedSubagentName("read_tool", "opencode-worktree")).toBe(true);
    expect(isBlockedSubagentName("read_tool", "opencode_worktree")).toBe(true);
    expect(isBlockedSubagentName("read")).toBe(false);
    expect(isBlockedSubagentName("mcp_opencode-skill_load")).toBe(false);
  });
});
