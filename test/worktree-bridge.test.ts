import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { AgySessionBridge } from "../src/session-bridge.js";
import { deriveToolTitle, normalizeToolDisplayName } from "../src/session-tools.js";
import { canonicalizePath, canonicalizePathAsync, createNdjsonLineParser, normalizePathKey } from "../src/mcp-http.js";
import { isBlockedSubagentName } from "../src/subagent-broker.js";
import { resolveWorktreeToolKind } from "../src/session-permissions.js";
import {
  WorktreeBridgeHost,
  buildOpenCodeWorktreeInstructionBlock,
  isOpenCodeWorktreeToolName,
  normalizeRecordedWorktrees,
  type OpenCodeWorktreeHostContext,
} from "../src/worktree-bridge.js";

const PACKAGE_VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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
      "opencode_worktree_remove",
      "opencode_worktree_create",
      "opencode_worktree_list",
      "opencode-worktree_remove",
      "mcp_opencode_worktree_remove",
      "opencode_worktree_deadbeef_remove",
    ]) {
      expect(isOpenCodeWorktreeToolName(name)).toBe(true);
    }
    for (const name of ["opencode-skill", "mcp_opencode-skill_load", "opencode-worktree_other", "opencode_worktree_other", "worktree_list"]) {
      expect(isOpenCodeWorktreeToolName(name)).toBe(false);
    }
  });

  test("resolveWorktreeToolKind resolves flattened worktree tool names", () => {
    expect(resolveWorktreeToolKind("opencode_worktree_remove")).toBe("remove");
    expect(resolveWorktreeToolKind("opencode_worktree_create")).toBe("create");
    expect(resolveWorktreeToolKind("opencode_worktree_list")).toBe("list");
    expect(resolveWorktreeToolKind("opencode_worktree_session_move")).toBe("session_move");
    expect(resolveWorktreeToolKind("mcp_opencode-worktree_worktree_remove")).toBe("remove");
    expect(resolveWorktreeToolKind("antigravity.opencode_worktree_remove")).toBe("remove");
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

describe("opencode-worktree tools/list annotations", () => {
  test("tools/list returns exact annotations for all four tools", async () => {
    await withTempDir("agy-worktree-annotations-", async (root) => {
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: {
            list: async () => [],
            create: async () => ({ directory: root }),
            remove: async () => {},
          },
          session: { move: async () => {} },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_annotations", root);
        expect(server).toBeDefined();
        const listRes = await callMcpRpc(server!.url, tokenOf(server!), "tools/list");
        expect(listRes.status).toBe(200);
        const byName = new Map<string, any>((listRes.body.result.tools as any[]).map((t) => [t.name, t]));
        expect(byName.get("worktree_list")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        expect(byName.get("worktree_create")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
        expect(byName.get("worktree_remove")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
        expect(byName.get("session_move")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      } finally {
        await host.dispose();
      }
    });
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

  test("worktree_list normalizes the WorktreeDomain array response and rejects unexpected arguments", async () => {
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

        current = { worktrees: [{ directory: first, strategy: "root" }] };
        const nonArray = await callTool(server!, "worktree_list", {});
        expect(JSON.parse(nonArray.content[0].text)).toEqual({ worktrees: [] });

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

        for (const badName of ["../outside", "sub/dir", "sub\\dir", "C:leaf", ".", "..", ".env", ".git", ".ssh"]) {
          const invalidName = await callTool(server!, "worktree_create", { name: badName });
          expect(invalidName.isError).toBe(true);
          expect(invalidName.content[0].text).toContain('"name"');
        }

        const validLeaf = await callTool(server!, "worktree_create", { name: "release.1" });
        expect(validLeaf.isError).toBeUndefined();
        expect(inputs[3]).toEqual({ projectID: "proj_1", name: "release.1" });

        expect(inputs.length).toBe(4);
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
        const canonicalWorktree = fs.realpathSync.native(worktreeDir);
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

        const canonicalJunctionTarget = fs.realpathSync.native(junctionTarget);
        expect(fs.realpathSync.native(junctionLink)).toBe(canonicalJunctionTarget);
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
        const canonicalTarget = fs.realpathSync.native(target);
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
        expect(moveCalls[2]).toEqual({ sessionID: "ses_move", directory: fs.realpathSync.native(os.homedir()), delivery: "queue" });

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

  test("session_move refuses workspace-managed sessions and gates external directories without save widening", async () => {
    await withTempDir("agy-worktree-move-gate-", async (root) => {
      const projectRoot = path.join(root, "project");
      const insideRoot = path.join(projectRoot, "sub");
      const recordedWt = path.join(root, "recorded-wt");
      const recordedSub = path.join(recordedWt, "nested");
      const externalDir = path.join(root, "external");
      const externalDenied = path.join(root, "external-denied");
      for (const dir of [insideRoot, recordedSub, externalDir, externalDenied]) fs.mkdirSync(dir, { recursive: true });

      const moveCalls: any[] = [];
      const permissionCalls: any[] = [];
      let workspaceID: string | undefined;
      let getThrows = false;
      let denyExternal = false;
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: { list: async () => [{ directory: recordedWt }] },
          session: {
            get: async () => {
              if (getThrows) throw new Error("session lookup failed");
              return { id: "ses_move_gate", location: { directory: projectRoot, ...(workspaceID !== undefined ? { workspaceID } : {}) } };
            },
            move: async (input: any) => {
              moveCalls.push(input);
            },
          },
          permission: {
            assert: async (request: any) => {
              permissionCalls.push(request);
              if (denyExternal) throw new Error("external directory denied by test");
            },
          },
        } as unknown as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_move_gate", projectRoot);

        // Workspace-managed sessions are refused with the fixed message and never move.
        workspaceID = "ws_1";
        const refused = await callTool(server!, "session_move", { directory: insideRoot });
        expect(refused.isError).toBe(true);
        expect(refused.content[0].text).toBe("Cannot move a workspace-managed session to another directory.");
        expect(moveCalls.length).toBe(0);
        expect(permissionCalls.length).toBe(0);
        workspaceID = undefined;

        // A failing session lookup fails open and the move proceeds.
        getThrows = true;
        const lookupFailOpen = await callTool(server!, "session_move", { directory: insideRoot });
        expect(lookupFailOpen.isError).toBeUndefined();
        getThrows = false;
        expect(moveCalls.length).toBe(1);
        expect(permissionCalls.length).toBe(0);

        // Moving inside the project root needs no external-directory prompt.
        const movesBeforeInside = moveCalls.length;
        const inside = await callTool(server!, "session_move", { directory: insideRoot });
        expect(inside.isError).toBeUndefined();
        expect(moveCalls.length).toBe(movesBeforeInside + 1);
        expect(permissionCalls.length).toBe(0);

        // Moving to a recorded worktree (or inside it) needs no external-directory prompt.
        const recorded = await callTool(server!, "session_move", { directory: recordedWt });
        expect(recorded.isError).toBeUndefined();
        const recordedNested = await callTool(server!, "session_move", { directory: recordedSub });
        expect(recordedNested.isError).toBeUndefined();
        expect(permissionCalls.length).toBe(0);

        // Moving outside the project root and recorded worktrees asserts external_directory without save.
        const external = await callTool(server!, "session_move", { directory: externalDir });
        expect(external.isError).toBeUndefined();
        expect(permissionCalls.length).toBe(1);
        expect(permissionCalls[0]).toEqual({
          sessionID: "ses_move_gate",
          action: "external_directory",
          resources: [fs.realpathSync.native(externalDir)],
        });
        expect("save" in permissionCalls[0]).toBe(false);
        expect(moveCalls.at(-1)).toEqual({ sessionID: "ses_move_gate", directory: fs.realpathSync.native(externalDir), delivery: "queue" });

        // A denied external-directory assertion blocks the move.
        denyExternal = true;
        const movesBeforeDenied = moveCalls.length;
        const denied = await callTool(server!, "session_move", { directory: externalDenied });
        expect(denied.isError).toBe(true);
        expect(moveCalls.length).toBe(movesBeforeDenied);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_remove maps non-forceRequired failures to fixed strings without leaking raw Git prose", async () => {
    await withTempDir("agy-worktree-remove-fixed-", async (root) => {
      const cwd = path.join(root, "current");
      const worktreeDir = path.join(root, "wt-fixed");
      fs.mkdirSync(cwd);
      fs.mkdirSync(worktreeDir);

      let failureMode: "generic" | "missing" | "strategy" = "generic";
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_1",
          worktree: {
            list: async () => [{ directory: worktreeDir }],
            remove: async () => {
              if (failureMode === "missing") {
                throw Object.assign(new Error("fatal: '/gone' does not exist raw-git-prose"), {
                  _tag: "WorktreeError",
                  name: "WorktreeError",
                  data: { message: "fatal: '/gone' does not exist raw-git-prose" },
                });
              }
              if (failureMode === "strategy") {
                throw Object.assign(new Error("No removal strategy is available on this platform raw-git-prose"), {
                  _tag: "WorktreeError",
                  name: "WorktreeError",
                  data: { message: "No removal strategy is available on this platform raw-git-prose" },
                });
              }
              throw Object.assign(new Error("fatal: git prose exploded token=ghp_1234567890abcdef"), {
                _tag: "WorktreeError",
                name: "WorktreeError",
                data: { message: "fatal: git prose exploded token=ghp_1234567890abcdef" },
              });
            },
          },
          permission: { assert: async () => {} },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_remove_fixed", cwd);

        const generic = await callTool(server!, "worktree_remove", { directory: worktreeDir, force: true });
        expect(generic.isError).toBe(true);
        expect(generic.content[0].text).toContain("Failed to remove worktree");
        expect(generic.content[0].text).toContain("Call worktree_list");
        expect(generic.content[0].text).not.toContain("fatal:");
        expect(generic.content[0].text).not.toContain("git prose exploded");
        expect(generic.content[0].text).not.toContain("ghp_1234567890abcdef");

        failureMode = "missing";
        const missing = await callTool(server!, "worktree_remove", { directory: worktreeDir, force: true });
        expect(missing.isError).toBe(true);
        expect(missing.content[0].text).toContain("no longer exists");
        expect(missing.content[0].text).toContain("Call worktree_list");
        expect(missing.content[0].text).not.toContain("fatal:");
        expect(missing.content[0].text).not.toContain("raw-git-prose");

        failureMode = "strategy";
        const strategy = await callTool(server!, "worktree_remove", { directory: worktreeDir, force: true });
        expect(strategy.isError).toBe(true);
        expect(strategy.content[0].text).toContain("removal strategy is unavailable");
        expect(strategy.content[0].text).toContain("Call worktree_list");
        expect(strategy.content[0].text).not.toContain("raw-git-prose");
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

  test("concurrent worktree_list refresh calls for the same project coalesce into one refresh", async () => {
    await withTempDir("agy-worktree-refresh-singleflight-", async (root) => {
      const recorded = [{ directory: path.join(root, "wt-single") }];
      const refreshCalls: Array<{ projectID: string }> = [];
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      let releaseRefresh: (() => void) | undefined;
      const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_single",
          worktree: {
            list: async () => recorded,
            refresh: async (input) => {
              refreshCalls.push(input);
              await refreshGate;
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_single", root);
        expect(server).toBeDefined();
        const calls = Array.from({ length: 5 }, () => callTool(server!, "worktree_list", { refresh: true }));
        const startDeadline = Date.now() + 2_000;
        while (refreshCalls.length < 1 && Date.now() < startDeadline) await wait(5);
        expect(refreshCalls.length).toBe(1);
        await wait(50);
        expect(refreshCalls.length).toBe(1);
        releaseRefresh?.();
        const results = await Promise.all(calls);
        for (const result of results) {
          expect(result.isError).toBeUndefined();
          expect(JSON.parse(result.content[0].text)).toEqual({ worktrees: recorded });
        }
        expect(refreshCalls).toEqual([{ projectID: "proj_single" }]);
      } finally {
        await host.dispose().catch(() => {});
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

        // Generic WorktreeError without forceRequired maps to a fixed string (raw prose must not leak)
        removeErrorMode = "genericWorktree";
        const genericErr = await callTool(server!, "worktree_remove", { directory: dirtyWt, force: true });
        expect(genericErr.isError).toBe(true);
        expect(genericErr.content[0].text).toContain("Failed to remove worktree");
        expect(genericErr.content[0].text).toContain("Call worktree_list");
        expect(genericErr.content[0].text).not.toContain("Git failed to prune worktree");
        expect(genericErr.content[0].text).not.toContain("forceRequired: true");
      } finally {
        await host.dispose();
      }
    });
  });

  test("canonicalizePath resolves the nearest existing ancestor through a junction for missing leaves", async () => {
    await withTempDir("agy-worktree-canon-", async (root) => {
      const realParent = path.join(root, "real-parent");
      fs.mkdirSync(realParent);
      const link = path.join(root, "benign-link");
      fs.symlinkSync(realParent, link, process.platform === "win32" ? "junction" : "dir");

      const expectedMissing = path.join(fs.realpathSync.native(realParent), "missing", "leaf.txt");
      expect(normalizePathKey(canonicalizePath(path.join(link, "missing", "leaf.txt")))).toBe(normalizePathKey(expectedMissing));
      expect(normalizePathKey(canonicalizePath(link))).toBe(normalizePathKey(fs.realpathSync.native(realParent)));
    });
  });

  test("worktree_create canonicalizes a missing directory leaf through a junction before the sensitive-path gate", async () => {
    await withTempDir("agy-worktree-create-canon-", async (root) => {
      const sensitiveDir = path.join(root, ".env.d");
      fs.mkdirSync(sensitiveDir);
      const link = path.join(root, "benign-parent");
      fs.symlinkSync(sensitiveDir, link, process.platform === "win32" ? "junction" : "dir");

      const created: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_canon",
          worktree: {
            create: async (input) => {
              created.push(input);
              return { directory: path.join(root, "created-wt") };
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_create_canon", root);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", {
          name: "worktree_create",
          arguments: { directory: path.join(link, "new-worktree") },
        });
        expect(res.body.result.isError).toBe(true);
        expect(res.body.result.content[0].text).toContain('Refused sensitive path "directory"');
        expect(created).toHaveLength(0);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_remove re-checks the capability after the permission await and skips the mutation", async () => {
    await withTempDir("agy-worktree-remove-race-", async (root) => {
      const workspaceRoot = path.join(root, "workspace");
      fs.mkdirSync(workspaceRoot);
      const removable = path.join(root, "recorded-wt");
      fs.mkdirSync(removable);

      const removeCalls: any[] = [];
      let host!: WorktreeBridgeHost;
      host = new WorktreeBridgeHost(
        {
          projectID: "proj_race",
          worktree: {
            list: async () => [{ directory: removable }],
            remove: async (input) => {
              removeCalls.push(input);
            },
          },
          permission: {
            assert: async () => {
              await host.revokeSession("ses_remove_race");
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_remove_race", workspaceRoot);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", {
          name: "worktree_remove",
          arguments: { directory: removable },
        });
        expect(res.body.result).toBeUndefined();
        expect(String(res.body.error?.message ?? "")).toContain("revoked");
        expect(removeCalls).toHaveLength(0);
      } finally {
        await host.dispose();
      }
    });
  });

  test("worktree_list re-checks the capability after the lookup await and returns no data", async () => {
    await withTempDir("agy-worktree-list-race-", async (root) => {
      let host!: WorktreeBridgeHost;
      host = new WorktreeBridgeHost(
        {
          projectID: "proj_race",
          worktree: {
            list: async () => {
              await host.revokeSession("ses_list_race");
              return [{ directory: path.join(root, "wt") }];
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_list_race", root);
        const res = await callMcpRpc(server!.url, tokenOf(server!), "tools/call", { name: "worktree_list", arguments: {} });
        expect(res.body.result).toBeUndefined();
        expect(String(res.body.error?.message ?? "")).toContain("revoked");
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
      "opencode_worktree_remove",
      "opencode_worktree_create",
      "opencode_worktree_list",
      "opencode_worktree_session_move",
      "opencode-worktree_worktree_remove",
      "mcp_opencode_worktree_worktree_remove",
      "mcp_opencode_worktree_deadbeef_worktree_create",
      "opencode_worktree_deadbeef_remove",
      "opencode_subagent_run",
      "opencode-subagent_run",
      "mcp_opencode_subagent_run",
      "opencode_delegate_run",
      "opencode_worktree:remove",
      "opencode_worktree/remove",
    ]) {
      expect(isBlockedSubagentName(name)).toBe(true);
    }
    expect(isBlockedSubagentName("read_tool", "opencode-worktree")).toBe(true);
    expect(isBlockedSubagentName("read_tool", "opencode_worktree")).toBe(true);
    expect(isBlockedSubagentName("read")).toBe(false);
    expect(isBlockedSubagentName("opencode_execute")).toBe(false);
    expect(isBlockedSubagentName("worktree_notes")).toBe(false);
    expect(isBlockedSubagentName("mcp_opencode-skill_load")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tear Property-Based Tests — Worktree Tool Matching & Recorded Worktree Normalization
// ---------------------------------------------------------------------------

const worktreeHex8Gen = gen
  .array(gen.constantFrom(..."0123456789abcdefABCDEF"), { minLength: 8, maxLength: 8 })
  .map((chars) => chars.join(""));

propTest(
  "isOpenCodeWorktreeToolName matches optional 8-hex suffixes without false positives",
  property(
    gen.record({
      prefix: gen.constantFrom("", "mcp_", "MCP_"),
      server: gen.constantFrom("opencode-worktree", "opencode_worktree", "OpenCode-Worktree"),
      hex8: gen.option(worktreeHex8Gen),
      tool: gen.constantFrom("", "_worktree_list", "_worktree_create", "_worktree_remove", "_session_move"),
      pad: gen.constantFrom("", "  "),
      invalidName: gen.oneOf(
        worktreeHex8Gen.map((h) => `mcp_opencode-worktree_${h.slice(0, 7)}_worktree_create`),
        worktreeHex8Gen.map((h) => `mcp_opencode-worktree_${h}f_session_move`),
        gen.constantFrom(
          "mcp_opencode-worktree_zzzzzzzz_worktree_list",
          "opencode-worktree_other",
          "opencode-worktree_list_extra",
          "my_opencode-worktree_session_move",
          "mcp_opencode-skill_load",
          "worktree_list",
          "",
        ),
      ),
    }),
    ({ prefix, server, hex8, tool, pad, invalidName }) => {
      const valid = `${pad}${prefix}${server}${hex8 ? `_${hex8}` : ""}${tool}${pad}`;
      expect(isOpenCodeWorktreeToolName(valid)).toBe(true);
      expect(isOpenCodeWorktreeToolName(invalidName)).toBe(false);
    },
  )
    .example([
      {
        prefix: "mcp_",
        server: "opencode-worktree",
        hex8: "31d11329",
        tool: "_worktree_create",
        pad: "",
        invalidName: "mcp_opencode-worktree_31d1132_worktree_create",
      },
    ])
    .example([
      {
        prefix: "",
        server: "opencode_worktree",
        hex8: "deadbeef",
        tool: "_session_move",
        pad: " ",
        invalidName: "opencode-worktree_other",
      },
    ]),
);

const worktreeItemGen = gen.oneOf(
  gen.record({
    directory: gen.constantFrom("/repo/wt-a", "/repo/wt-b", "C:\\work\\wt-1"),
    strategy: gen.oneOf(gen.constant(undefined), gen.constantFrom("branch", "  root  ", "   ", "", 42 as any)),
  }),
  gen.constantFrom(null, undefined, 42, "str", {}, { directory: "" }, { directory: "   " }, { directory: 123 }),
);

propTest(
  "normalizeRecordedWorktrees is idempotent, accepts the WorktreeDomain array, trims strategies, and drops malformed entries",
  property(
    gen.record({
      items: gen.array(worktreeItemGen, { minLength: 0, maxLength: 6 }),
      wrapper: gen.constantFrom("array", "malformed_null", "malformed_obj"),
    }),
    ({ items, wrapper }) => {
      const input = wrapper === "array" ? items : wrapper === "malformed_null" ? null : { data: "not-an-array" };

      const normalized = normalizeRecordedWorktrees(input);

      if (wrapper === "malformed_null" || wrapper === "malformed_obj") {
        expect(normalized).toEqual([]);
      } else {
        const expected = items
          .filter(
            (item): item is { directory: string; strategy?: unknown } =>
              Boolean(item && typeof item === "object" && typeof (item as any).directory === "string" && (item as any).directory.trim()),
          )
          .map((item) => ({
            directory: item.directory,
            ...(typeof item.strategy === "string" && item.strategy.trim() ? { strategy: item.strategy.trim() } : {}),
          }));
        expect(normalized).toEqual(expected);
      }

      for (const entry of normalized) {
        expect(typeof entry.directory).toBe("string");
        expect(entry.directory.trim().length).toBeGreaterThan(0);
        if ("strategy" in entry) {
          expect(typeof entry.strategy).toBe("string");
          expect(entry.strategy!.length).toBeGreaterThan(0);
          expect(entry.strategy).toBe(entry.strategy!.trim());
        }
      }

      // Idempotency on the normalized array
      expect(normalizeRecordedWorktrees(normalized)).toEqual(normalized);
      expect(normalizeRecordedWorktrees({ data: normalized })).toEqual([]);
    },
  )
    .example([
      {
        items: [
          { directory: "/wt/a", strategy: "  branch  " },
          { directory: "   " },
          null,
          { directory: "/wt/b", strategy: "   " },
        ],
        wrapper: "array",
      },
    ])
    .example([
      {
        items: [{ directory: "/wt/a", strategy: "root" }],
        wrapper: "malformed_obj",
      },
    ]),
);

// ---------------------------------------------------------------------------
// Tear Property-Based Tests — Worktree Instruction Block, Error Extraction & Path Validation
// ---------------------------------------------------------------------------

const errorLeafStyleGen = gen.constantFrom(
  "worktreeData",
  "dataBoolean",
  "flatTag",
  "flatBoolean",
  "errorMessage",
);
const errorLeafTextGen = gen.constantFrom(
  { text: "Worktree has uncommitted changes", dirty: true },
  { text: "working tree contains modified files", dirty: true },
  { text: "untracked files present", dirty: true },
  { text: "worktree is dirty", dirty: true },
  { text: "git worktree prune failed", dirty: false },
  { text: "permission denied by repository", dirty: false },
  { text: "fatal: cannot remove worktree", dirty: false },
);
const errorWrapperFieldGen = gen.constantFrom("cause", "error", "failure", "reason", "reasons");
const errorForceFlagGen = gen.oneOf(gen.constant(undefined), gen.constant(true), gen.constant(false));

async function callRemoveWithThrownError(makeError: () => unknown, force = false) {
  const base = path.join(os.tmpdir(), `agy-worktree-pbt-${process.pid}`);
  const cwd = path.join(base, "cwd");
  const target = path.join(base, "recorded-wt");
  const host = new WorktreeBridgeHost(
    {
      projectID: "proj_pbt",
      worktree: {
        list: async () => [{ directory: target }],
        remove: async () => {
          throw makeError();
        },
      },
      permission: { assert: async () => {} },
    },
    () => undefined,
  );
  const cap = { sessionID: "ses_pbt", cwd, token: "pbt-token", tokenHash: Buffer.alloc(0) };
  (host as any).server.capabilities.set(cap.sessionID, cap);
  try {
    const result = await (host as any).callRemove(cap, { directory: target, force });
    return { threw: false as const, isError: result.isError === true, text: result.content[0].text as string };
  } catch (error) {
    return { threw: true as const, message: error instanceof Error ? error.message : String(error) };
  } finally {
    await host.dispose();
  }
}

propTest(
  "extractWorktreeError via WorktreeBridgeHost traverses nested reason links, cycles, and forceRequired regex classification",
  property(
    gen.record({
      fields: gen.array(errorWrapperFieldGen, { minLength: 1, maxLength: 3 }),
      style: errorLeafStyleGen,
      leaf: errorLeafTextGen,
      forceFlag: errorForceFlagGen,
      cycle: gen.bool(),
      force: gen.bool(),
    }),
    async ({ fields, style, leaf, forceFlag, cycle, force }) => {
      const pathFields = cycle ? fields.map((field) => (field === "cause" ? "error" : field)) : fields;
      let leafNode: unknown;
      if (style === "worktreeData") {
        leafNode = {
          _tag: "WorktreeError",
          name: "WorktreeError",
          data: { message: leaf.text, ...(forceFlag === undefined ? {} : { forceRequired: forceFlag }) },
        };
      } else if (style === "dataBoolean") {
        leafNode = { data: { message: leaf.text, forceRequired: forceFlag === true } };
      } else if (style === "flatTag") {
        leafNode =
          forceFlag === undefined
            ? { _tag: "WorktreeError", message: leaf.text }
            : { _tag: "RemoveError", message: leaf.text, forceRequired: forceFlag };
      } else if (style === "flatBoolean") {
        leafNode = { message: leaf.text, forceRequired: forceFlag === true };
      } else {
        const error = new Error(leaf.text);
        if (forceFlag !== undefined) (error as any).forceRequired = forceFlag;
        leafNode = error;
      }
      let current: unknown = leafNode;
      for (let i = pathFields.length - 1; i >= 0; i -= 1) {
        const field = pathFields[i]!;
        current = field === "reasons" ? { reasons: [current] } : { [field]: current };
      }
      if (cycle) (current as Record<string, unknown>).cause = current;
      const expectedForceRequired = leaf.dirty || forceFlag === true;
      const outcome = await callRemoveWithThrownError(() => current, force);
      expect(outcome.threw).toBe(false);
      if (outcome.threw) return;
      expect(outcome.isError).toBe(true);
      if (!force && expectedForceRequired) {
        expect(outcome.text).toContain(leaf.text);
        expect(outcome.text).toContain("forceRequired: true");
        expect(outcome.text).toContain("force: true");
      } else {
        // Non-forceRequired failures map to fixed strings; raw upstream prose must not leak.
        expect(outcome.text).not.toContain("forceRequired: true");
        expect(outcome.text).toContain("Failed to remove worktree");
        expect(outcome.text).not.toContain(leaf.text);
      }
    },
  ).example([
    {
      fields: ["cause", "reasons"],
      style: "worktreeData",
      leaf: { text: "Worktree has uncommitted changes", dirty: true },
      forceFlag: true,
      cycle: false,
      force: false,
    },
  ]),
);

const throwingGetterFieldGen = gen.constantFrom(
  "data",
  "_tag",
  "name",
  "message",
  "forceRequired",
  "cause",
  "error",
  "failure",
  "reason",
  "reasons",
  "symbol",
);

propTest(
  "extractWorktreeError via WorktreeBridgeHost never reports success for errors with throwing getters",
  property(
    gen.record({
      field: throwingGetterFieldGen,
    }),
    async ({ field }) => {
      const error = new Error("outer message");
      const explode = () => {
        throw new Error("getter exploded");
      };
      if (field === "symbol") {
        const sym = Symbol("throwing");
        Object.defineProperty(error, sym, { get: explode, configurable: true });
      } else {
        Object.defineProperty(error, field, { get: explode, configurable: true });
      }
      const outcome = await callRemoveWithThrownError(() => error, false);
      expect(outcome.threw).toBe(true);
      if (outcome.threw) {
        expect(outcome.message).toContain("getter exploded");
      }
    },
  ).example([{ field: "cause" }]),
);

propTest(
  "extractWorktreeError via WorktreeBridgeHost ignores unvisited throwing getters when forceRequired data is present",
  property(
    gen.record({
      field: gen.constantFrom("cause", "error", "failure", "reason", "reasons", "symbol"),
    }),
    async ({ field }) => {
      const error: Record<string, unknown> = {
        _tag: "WorktreeError",
        name: "WorktreeError",
        data: { message: "Worktree has uncommitted changes", forceRequired: true },
      };
      const explode = () => {
        throw new Error("getter exploded");
      };
      if (field === "symbol") {
        const sym = Symbol("throwing-unvisited");
        Object.defineProperty(error, sym, { get: explode, configurable: true });
      } else {
        Object.defineProperty(error, field, { get: explode, configurable: true });
      }
      const outcome = await callRemoveWithThrownError(() => error, false);
      expect(outcome.threw).toBe(false);
      if (outcome.threw) return;
      expect(outcome.isError).toBe(true);
      expect(outcome.text).toContain("forceRequired: true");
      expect(outcome.text).toContain("uncommitted changes");
    },
  ).example([{ field: "cause" }]),
);

async function validatePathArgViaHost(raw: unknown, field: "directory" | "from", cwd: string) {
  const host = new WorktreeBridgeHost({}, () => undefined);
  return (await (host as any).validatePathArg(raw, field, cwd)) as
    | { readonly resolved: string; readonly canonical: string }
    | { readonly content: readonly { readonly text: string }[]; readonly isError?: boolean };
}

const malformedPathGen = gen.oneOf(
  gen.constant(undefined),
  gen.constant(42),
  gen.constant(true),
  gen.constant(null),
  gen.constant({}),
  gen.constant([]),
  gen.constantFrom("", "   ", "\t\n", "bad\u0000path", "bad\u0001path", "bad\u007fpath"),
  gen.string({ minLength: 513, maxLength: 540 }),
);

propTest(
  "validatePathArg rejects malformed path arguments without resolving them",
  property(
    gen.record({
      raw: malformedPathGen,
      field: gen.constantFrom("directory", "from"),
    }),
    async ({ raw, field }) => {
      const cwd = path.join(os.tmpdir(), "agy-worktree-pbt-safe-cwd");
      const result = await validatePathArgViaHost(raw, field, cwd);
      expect("content" in result).toBe(true);
      if (!("content" in result)) return;
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain(`"${field}"`);
    },
  ).example([{ raw: "bad\u0001path", field: "directory" }]),
);

const sensitivePathGen = gen.constantFrom(
  ".env",
  ".env.local",
  ".ssh/config",
  "id_rsa",
  "id_ed25519.pub",
  ".aws/credentials",
  "secrets/api.txt",
  "credentials.json",
  "nested/.git/config",
  "keys/server.pem",
  "nested/deep/.npmrc",
  "token.json",
);

propTest(
  "validatePathArg refuses sensitive paths after resolving relative and nested segments",
  property(
    gen.record({
      raw: sensitivePathGen,
      field: gen.constantFrom("directory", "from"),
    }),
    async ({ raw, field }) => {
      const cwd = path.join(os.tmpdir(), "agy-worktree-pbt-safe-cwd");
      const result = await validatePathArgViaHost(raw, field, cwd);
      expect("content" in result).toBe(true);
      if (!("content" in result)) return;
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain(`Refused sensitive path "${field}"`);
    },
  ).example([{ raw: ".env", field: "from" }]),
);

propTest(
  "validatePathArg resolves safe relative, absolute, tilde, and parent paths inside the workspace",
  property(
    gen.record({
      form: gen.constantFrom("relative", "absolute", "tilde", "parent"),
      name: gen.constantFrom("alpha", "beta-dir", "nested/dir", "work-tree", "a.b"),
      field: gen.constantFrom("directory", "from"),
    }),
    async ({ form, name, field }) => {
      const cwd = path.join(os.tmpdir(), "agy-worktree-pbt-safe-cwd");
      const raw =
        form === "relative"
          ? name
          : form === "absolute"
            ? path.join(cwd, "abs", name)
            : form === "tilde"
              ? `~/${name}`
              : path.join("..", name);
      const expected = form === "tilde" ? path.join(os.homedir(), name) : path.resolve(cwd, raw);
      const result = await validatePathArgViaHost(raw, field, cwd);
      expect("content" in result).toBe(false);
      if ("content" in result) return;
      expect(result.resolved).toBe(expected);
      expect(normalizePathKey(result.canonical)).toBe(normalizePathKey(canonicalizePath(expected)));
    },
  ).example([{ form: "relative", name: "nested/dir", field: "directory" }]),
);

describe("worktree_remove hardening regressions", () => {
  test("rejects sensitive target paths before inventory or permission calls", async () => {
    await withTempDir("agy-worktree-sensitive-remove-", async (root) => {
      const cwd = path.join(root, "cwd");
      const sensitiveWt = path.join(root, "keys", ".env.d");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(sensitiveWt, { recursive: true });
      let listCalls = 0;
      const permissionCalls: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_sensitive",
          worktree: {
            list: async () => {
              listCalls += 1;
              return [{ directory: sensitiveWt }];
            },
            remove: async () => {},
          },
          permission: {
            assert: async (request) => {
              permissionCalls.push(request);
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_sens_remove", cwd);
        const res = await callTool(server!, "worktree_remove", { directory: sensitiveWt });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain('Refused sensitive path "directory"');
        expect(listCalls).toBe(0);
        expect(permissionCalls).toHaveLength(0);
      } finally {
        await host.dispose();
      }
    });
  });

  test("omits undefined agent in worktree_remove permission requests", async () => {
    await withTempDir("agy-worktree-no-agent-", async (root) => {
      const cwd = path.join(root, "cwd");
      const removable = path.join(root, "recorded-wt");
      fs.mkdirSync(cwd);
      fs.mkdirSync(removable);
      const requests: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_no_agent",
          worktree: {
            list: async () => [{ directory: removable }],
            remove: async () => {},
          },
          permission: {
            assert: async (request) => {
              requests.push(request);
            },
          },
        },
        () => undefined,
      );
      try {
        const server = await host.buildMcpServer("ses_no_agent", cwd);
        const res = await callTool(server!, "worktree_remove", { directory: removable });
        expect(res.isError).toBeUndefined();
        expect(requests).toHaveLength(1);
        expect("agent" in requests[0]).toBe(false);
        expect(requests[0]).toMatchObject({
          sessionID: "ses_no_agent",
          action: "edit",
          resources: [fs.realpathSync.native(removable)],
        });
      } finally {
        await host.dispose();
      }
    });
  });

  test("canonicalizePathAsync resolves existing paths and preserves missing leaf segments", async () => {
    await withTempDir("agy-canon-async-", async (root) => {
      const existing = path.join(root, "existing");
      fs.mkdirSync(existing);
      const missingLeaf = path.join(existing, "does-not-exist", "leaf.txt");
      const realExisting = fs.realpathSync.native(existing);
      expect(await canonicalizePathAsync(existing)).toBe(realExisting);
      expect(await canonicalizePathAsync(existing)).toBe(canonicalizePath(existing));
      expect(await canonicalizePathAsync(missingLeaf)).toBe(path.join(realExisting, "does-not-exist", "leaf.txt"));
      expect(await canonicalizePathAsync(missingLeaf)).toBe(canonicalizePath(missingLeaf));
    });
  });

  test("createNdjsonLineParser handles multi-line chunks and maxBytes UTF-8 boundaries", () => {
    const lines: string[] = [];
    let overflowed = 0;
    const parser = createNdjsonLineParser((line) => lines.push(line), {
      maxBytes: 10,
      onOverflow: () => { overflowed += 1; },
    });
    parser.push(Buffer.from('{"a":1}\n\n  {"b":2}  \n{"c":', "utf8"));
    parser.push(Buffer.from('3}\n', "utf8"));
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    expect(overflowed).toBe(0);

    // 4 emoji chars = 8 UTF-16 code units (<= 10) but 16 UTF-8 bytes (> 10).
    parser.push(Buffer.from("😀😀😀😀\n", "utf8"));
    expect(overflowed).toBe(1);
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });
});

describe("worktree bridge parallel canonicalization", () => {
  test("validatePathArg asynchronously canonicalizes through a directory junction", async () => {
    await withTempDir("agy-worktree-async-validate-", async (root) => {
      const realDir = path.join(root, "real-target");
      const aliasDir = path.join(root, "alias-link");
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, aliasDir, process.platform === "win32" ? "junction" : "dir");
      try {
        const result = await validatePathArgViaHost(aliasDir, "directory", root);
        expect("content" in result).toBe(false);
        if ("content" in result) return;
        expect(normalizePathKey(result.canonical)).toBe(normalizePathKey(fs.realpathSync.native(realDir)));
      } finally {
        try { if (process.platform === "win32") fs.rmdirSync(aliasDir); else fs.unlinkSync(aliasDir); } catch {}
      }
    });
  });

  test("worktree_remove matches a recorded worktree through a canonical alias among many entries", async () => {
    await withTempDir("agy-worktree-parallel-remove-", async (root) => {
      const cwd = path.join(root, "cwd");
      const realWt = path.join(root, "recorded-wt");
      const aliasWt = path.join(root, "alias-wt");
      const others = [path.join(root, "other-1"), path.join(root, "other-2"), path.join(root, "other-3")];
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(realWt, { recursive: true });
      for (const other of others) fs.mkdirSync(other, { recursive: true });
      fs.symlinkSync(realWt, aliasWt, process.platform === "win32" ? "junction" : "dir");
      const removedDirs: string[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_parallel_remove",
          worktree: {
            list: async () => [...others.map((directory) => ({ directory })), { directory: realWt }],
            remove: async (input: { directory: string }) => {
              removedDirs.push(input.directory);
            },
          },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_parallel_remove", cwd);
        const res = await callTool(server!, "worktree_remove", { directory: aliasWt });
        expect(res.isError).toBeUndefined();
        expect(res.content[0].text).toContain('"removed": true');
        expect(removedDirs).toEqual([realWt]);
      } finally {
        await host.dispose();
        try { if (process.platform === "win32") fs.rmdirSync(aliasWt); else fs.unlinkSync(aliasWt); } catch {}
      }
    });
  });

  test("worktree_remove rechecks the refreshed list after the permission wait", async () => {
    await withTempDir("agy-worktree-recheck-", async (root) => {
      const cwd = path.join(root, "cwd");
      const removable = path.join(root, "recorded-wt");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(removable, { recursive: true });
      let listCalls = 0;
      let removeCalls = 0;
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_recheck",
          worktree: {
            list: async () => {
              listCalls += 1;
              return listCalls === 1 ? [{ directory: removable }] : [];
            },
            remove: async () => {
              removeCalls += 1;
            },
          },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_recheck", cwd);
        const res = await callTool(server!, "worktree_remove", { directory: removable });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain("no longer a recorded OpenCode worktree");
        expect(removeCalls).toBe(0);
        expect(listCalls).toBeGreaterThanOrEqual(2);
      } finally {
        await host.dispose();
      }
    });
  });

  test("session_move inside a recorded worktree via canonical alias skips the external_directory ask", async () => {
    await withTempDir("agy-worktree-move-alias-", async (root) => {
      const cwd = path.join(root, "cwd");
      const recordedWt = path.join(root, "recorded-wt");
      const aliasWt = path.join(root, "alias-wt");
      const destination = path.join(recordedWt, "sub");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(destination, { recursive: true });
      fs.symlinkSync(recordedWt, aliasWt, process.platform === "win32" ? "junction" : "dir");
      const destinationViaAlias = path.join(aliasWt, "sub");
      const permissionCalls: any[] = [];
      const moveCalls: any[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_move_alias",
          worktree: {
            list: async () => [{ directory: recordedWt }],
          },
          session: {
            get: async () => ({ location: { directory: cwd } }),
            move: async (input: any) => {
              moveCalls.push(input);
            },
          },
          permission: {
            assert: async (request: any) => {
              permissionCalls.push(request);
            },
          },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("ses_move_alias", cwd);
        const res = await callTool(server!, "session_move", { directory: destinationViaAlias });
        expect(res.isError).toBeUndefined();
        expect(permissionCalls).toHaveLength(0);
        expect(moveCalls).toHaveLength(1);
        expect(normalizePathKey(moveCalls[0].directory)).toBe(normalizePathKey(await canonicalizePathAsync(destinationViaAlias)));
        expect(moveCalls[0].delivery).toBe("queue");
      } finally {
        await host.dispose();
        try { if (process.platform === "win32") fs.rmdirSync(aliasWt); else fs.unlinkSync(aliasWt); } catch {}
      }
    });
  });

  test("worktree_remove canonicalizes each recorded worktree path once across refresh and match validation", async () => {
    await withTempDir("agy-worktree-remove-canonical-once-", async (root) => {
      const cwd = path.join(root, "cwd");
      const recorded = path.join(root, "recorded-wt");
      const other = path.join(root, "other-wt");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(recorded, { recursive: true });
      fs.mkdirSync(other, { recursive: true });
      let listCalls = 0;
      let refreshCalls = 0;
      const removed: string[] = [];
      const host = new WorktreeBridgeHost(
        {
          projectID: "proj_canonical_once",
          worktree: {
            list: async () => {
              listCalls += 1;
              return listCalls === 1 ? [{ directory: other }] : [{ directory: recorded }, { directory: other }];
            },
            refresh: async () => {
              refreshCalls += 1;
            },
            remove: async (input: { directory: string }) => {
              removed.push(input.directory);
            },
          },
          permission: { assert: async () => {} },
        } as OpenCodeWorktreeHostContext,
        () => "build",
      );
      const realpathSpy = spyOn(fs.promises, "realpath");
      try {
        const server = await host.buildMcpServer("ses_canonical_once", cwd);
        const res = await callTool(server!, "worktree_remove", { directory: path.relative(cwd, recorded) });
        expect(res.isError).toBeUndefined();
        expect(refreshCalls).toBe(1);
        expect(listCalls).toBe(3);
        expect(removed).toEqual([recorded]);
        const canonicalCalls = (target: string) =>
          realpathSpy.mock.calls.filter(([p]) => normalizePathKey(String(p)) === normalizePathKey(target)).length;
        expect(canonicalCalls(recorded)).toBe(1);
        expect(canonicalCalls(other)).toBe(1);
        expect(canonicalCalls(cwd)).toBe(1);
      } finally {
        realpathSpy.mockRestore();
        await host.dispose();
      }
    });
  });
});
