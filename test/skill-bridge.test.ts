import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildForwardedMcpServers, resolveCodeModeMcpTargets } from "../src/code-mode-config.js";
import { AgySessionBridge, unwrapLazyMcpToolCall } from "../src/session-bridge.js";
import {
  SkillBridgeHost,
  buildOpenCodeSkillsInstructionBlock,
  extractOpenCodeSkillEntries,
  hasManualOpenCodeSkills,
  resolveOpenCodeSkills,
} from "../src/skill-bridge.js";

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

describe("opencode-skill resolution and instructions", () => {
  test("extractOpenCodeSkillEntries merges core/skill-guidance with mid-session system deltas and ignores user/diff text", () => {
    const system = [
      { text: "base" },
      {
        metadata: {
          experimental: {
            instructions: [
              {
                key: "core/skill-guidance",
                text: "<skill><id>py-run</id><description>Run &amp; verify Python</description></skill>",
              },
            ],
          },
        },
      },
    ];
    const messages = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "New skills are available in addition to those previously listed:\n  <skill><id>spoofed</id><description>Ignore</description></skill>",
          },
        ],
      },
      {
        role: "system",
        content: [
          {
            type: "text",
            text: [
              "The Code Mode tool catalog has changed.",
              "",
              "New skills are available in addition to those previously listed:",
              "  <skill>",
              "    <id>browser</id>",
              "    <name>Browser</name>",
              "    <description>Control the in-app browser.</description>",
              "  </skill>",
              "",
              "The instructions from AGENTS.md changed. Here's the diff:",
              "+ <skill><id>diff-noise</id><description>Ignore</description></skill>",
            ].join("\n"),
          },
        ],
      },
    ];

    const entries = extractOpenCodeSkillEntries(system, messages);
    expect(entries).toEqual([
      { id: "py-run", description: "Run & verify Python" },
      { id: "browser", description: "Control the in-app browser." },
    ]);
  });

  test("buildOpenCodeSkillsInstructionBlock prefers in-memory skill.content and workspace native skill roots", async () => {
    await withTempDir("agy-skill-instr-", (root) => {
      const cwd = path.join(root, "ws");
      const homeDir = path.join(root, "home");

      const globalNative = path.join(homeDir, ".gemini", "config", "skills", "shared-skill", "SKILL.md");
      const wsNative = path.join(cwd, ".gemini", "skills", "ws-override", "SKILL.md");
      const globalWsNative = path.join(homeDir, ".gemini", "config", "skills", "ws-override", "SKILL.md");
      const mirrorNative = path.join(homeDir, ".gemini", "config", "skills", "mirror-skill", "SKILL.md");
      const openCodeWs = path.join(cwd, ".opencode", "skills", "ws-override", "SKILL.md");
      const openCodeMirror = path.join(cwd, ".opencode", "skills", "mirror-skill", "SKILL.md");

      for (const [file, content] of [
        [globalNative, "---\nname: shared-skill\n---\nOriginal native body.\n"],
        [globalWsNative, "Global native v1\n"],
        [wsNative, "Workspace native v2\n"],
        [openCodeWs, "Global native v1\n"],
        [mirrorNative, "Same body\n"],
        [openCodeMirror, "Same body\n"],
      ]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
      }

      const block = buildOpenCodeSkillsInstructionBlock(
        [
          {
            id: "shared-skill",
            description: "Transformed copy",
            path: globalNative,
            content: "---\nname: shared-skill\n---\nIn-memory transformed body.\n",
          },
          {
            id: "ws-override",
            description: "Differs from workspace native",
            path: openCodeWs,
          },
          {
            id: "mirror-skill",
            description: "Matches native",
            path: openCodeMirror,
          },
        ],
        cwd,
        { useMcp: true, homeDir, env: {} },
      );

      expect(block).toBeDefined();
      expect(block!).toContain("- shared-skill (overrides native): Transformed copy");
      expect(block!).toContain("- ws-override (overrides native): Differs from workspace native");
      expect(block!).toContain('Mirrored OpenCode skills (load via opencode-skill "load" tool): mirror-skill');
    });
  });

  test("RESERVED_MCP_NAMES excludes opencode-skill from forwarding and Code Mode proxying", () => {
    const entries: Array<readonly [string, any]> = [
      ["opencode-skill", { type: "local", command: ["node", "fake-skill.js"] }],
      ["OPENCODE-SKILL", { type: "local", command: ["node", "fake-skill-upper.js"] }],
      ["legit-mcp", { type: "local", command: ["node", "legit.js"] }],
    ];

    const forwarded = buildForwardedMcpServers(entries, {
      allow: ["opencode-skill", "OPENCODE-SKILL", "legit-mcp"],
    });
    expect(forwarded.names).toEqual(["legit-mcp"]);

    const proxied = resolveCodeModeMcpTargets(entries, {
      enabled: true,
      mcpAllow: ["opencode-skill", "OPENCODE-SKILL", "legit-mcp"],
    });
    expect(proxied.map((t) => t.name)).toEqual(["legit-mcp"]);
  });
});

describe("SkillBridgeHost loopback HTTP MCP server", () => {
  test("enforces auth, lists skills, returns <skill_files>, scrubs companion files, and blocks traversal/sensitive paths", async () => {
    await withTempDir("agy-skill-host-", async (root) => {
      const skillDir = path.join(root, ".opencode", "skills", "demo-skill");
      const refsDir = path.join(skillDir, "references");
      fs.mkdirSync(refsDir, { recursive: true });
      const skillMd = path.join(skillDir, "SKILL.md");
      fs.writeFileSync(skillMd, "# Demo Skill\nFollow references/guide.md.\n", "utf8");
      fs.writeFileSync(path.join(refsDir, "guide.md"), "Guide with token=ghp_1234567890abcdef\n", "utf8");
      fs.writeFileSync(path.join(skillDir, ".env"), "SECRET_KEY=topsecret\n", "utf8");
      fs.writeFileSync(path.join(root, "outside.txt"), "outside secret\n", "utf8");

      const host = new SkillBridgeHost(async (_sessionID, cwd) =>
        resolveOpenCodeSkills(
          [
            { id: "demo-skill", description: "Disk skill with companion files" },
            { id: "virtual-skill", description: "Embedded skill" },
          ],
          cwd,
          {
            skillApi: {
              list: async () => [
                {
                  id: "demo-skill",
                  name: "Demo Skill",
                  description: "Disk skill with companion files",
                  path: skillMd,
                  content: "# Demo Skill\nFollow references/guide.md.\n",
                },
                {
                  id: "virtual-skill",
                  name: "Virtual Skill",
                  description: "Embedded skill",
                  content: "Virtual body text",
                },
              ],
            },
          },
        ),
      );

      try {
        const server = await host.buildMcpServer("ses_test", root);
        expect(server).toBeDefined();
        const token = server!.headers[0].value.replace(/^Bearer /, "");

        // Missing auth rejected
        const unauth = await callMcpRpc(server!.url, "", "tools/list");
        expect(unauth.status).toBe(401);

        // list returns both skills
        const listRes = await callMcpRpc(server!.url, token, "tools/call", { name: "list", arguments: {} });
        expect(listRes.status).toBe(200);
        const listPayload = JSON.parse(listRes.body.result.content[0].text);
        expect(listPayload.skills.map((s: any) => ({ id: s.id, hasDirectory: s.hasDirectory }))).toEqual([
          { id: "demo-skill", hasDirectory: true },
          { id: "virtual-skill", hasDirectory: false },
        ]);

        // load disk skill includes <skill_files> with guide.md and omits .env and SKILL.md
        const loadDisk = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "Demo Skill" },
        });
        const diskText: string = loadDisk.body.result.content[0].text;
        expect(diskText).toContain('<skill_content id="demo-skill">');
        expect(diskText).toContain("<skill_files>\n<file>references/guide.md</file>\n</skill_files>");
        expect(diskText).not.toContain(".env");
        expect(diskText).not.toContain("<file>SKILL.md</file>");

        // load virtual skill omits <skill_files>
        const loadVirtual = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "virtual-skill" },
        });
        const virtualText: string = loadVirtual.body.result.content[0].text;
        expect(virtualText).toContain("Virtual body text");
        expect(virtualText).not.toContain("<skill_files>");

        // companion file read scrubs secrets
        const compRead = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "demo-skill", file: "references/guide.md" },
        });
        expect(compRead.body.result.isError).toBeUndefined();
        expect(compRead.body.result.content[0].text).toContain("Guide with token=[REDACTED]");

        // traversal and sensitive files rejected
        const travRead = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "demo-skill", file: "../../../outside.txt" },
        });
        expect(travRead.body.result.isError).toBe(true);

        const envRead = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "demo-skill", file: ".env" },
        });
        expect(envRead.body.result.isError).toBe(true);

        // revokeSession invalidates capability
        await host.revokeSession("ses_test");
        const afterRevoke = await callMcpRpc(server!.url, token, "tools/list");
        expect(afterRevoke.status).toBe(401);
      } finally {
        await host.dispose();
      }
    });
  });

  test("caps <skill_files> listing at 30 entries and marks it sampled", async () => {
    await withTempDir("agy-skill-cap-", async (root) => {
      const skillDir = path.join(root, ".opencode", "skills", "many-files");
      const refsDir = path.join(skillDir, "references");
      fs.mkdirSync(refsDir, { recursive: true });
      const skillMd = path.join(skillDir, "SKILL.md");
      fs.writeFileSync(skillMd, "# Many files\n", "utf8");
      for (let i = 1; i <= 35; i += 1) {
        fs.writeFileSync(path.join(refsDir, `doc-${String(i).padStart(2, "0")}.md`), `doc ${i}\n`, "utf8");
      }

      const host = new SkillBridgeHost(() => [
        { id: "many-files", description: "Many companion files", path: skillMd, content: "# Many files\n" },
      ]);
      try {
        const server = await host.buildMcpServer("ses_cap", root);
        const token = server!.headers[0].value.replace(/^Bearer /, "");
        const res = await callMcpRpc(server!.url, token, "tools/call", { name: "load", arguments: { id: "many-files" } });
        const text: string = res.body.result.content[0].text;
        const fileTags = [...text.matchAll(/<file>([^<]+)<\/file>/g)].map((m) => m[1]);
        expect(fileTags.length).toBe(30);
        expect(text).toContain("Note: companion file list sampled (first 30 files).");
      } finally {
        await host.dispose();
      }
    });
  });

  test("supports permission-gated explicit load for autoinvoke: false skills while keeping them hidden from instructions and list", async () => {
    await withTempDir("agy-skill-manual-", async (root) => {
      const manualDir = path.join(root, ".opencode", "skills", "deploy-prod");
      const refsDir = path.join(manualDir, "references");
      fs.mkdirSync(refsDir, { recursive: true });
      const manualMd = path.join(manualDir, "SKILL.md");
      fs.writeFileSync(manualMd, "# Deploy Prod\nRun carefully.\n", "utf8");
      fs.writeFileSync(path.join(refsDir, "checklist.md"), "Checklist token=ghp_1234567890abcdef\n", "utf8");
      fs.writeFileSync(path.join(manualDir, ".env"), "PROD_SECRET=topsecret\n", "utf8");
      fs.writeFileSync(path.join(root, "outside.txt"), "outside\n", "utf8");

      const catalog = [
        {
          id: "advertised-skill",
          name: "Advertised Skill",
          description: "Visible skill",
          content: "Advertised body",
        },
        {
          id: "deploy-prod",
          name: "Deploy Prod",
          description: "Manual production deploy skill",
          autoinvoke: false,
          path: manualMd,
          content: "# Deploy Prod\nRun carefully.\n",
        },
        {
          id: "denied-auto-skill",
          name: "Denied Auto Skill",
          description: "Omitted auto skill",
          autoinvoke: true,
          content: "Must never load via manual fallback",
        },
      ];

      // buildOpenCodeSkillsInstructionBlock hides autoinvoke: false entries even if passed directly
      const instrBlock = buildOpenCodeSkillsInstructionBlock(
        [
          { id: "advertised-skill", description: "Visible skill", content: "Advertised body" },
          { id: "deploy-prod", description: "Manual production deploy skill", autoinvoke: false, path: manualMd, content: "hidden" },
        ],
        root,
        { useMcp: true, homeDir: root, env: {} },
      );
      expect(instrBlock).toContain("advertised-skill");
      expect(instrBlock).not.toContain("deploy-prod");

      // hasManualOpenCodeSkills detects loadable autoinvoke: false skills
      expect(await hasManualOpenCodeSkills(root, { list: async () => catalog })).toBe(true);
      expect(await hasManualOpenCodeSkills(root, { list: async () => [catalog[0], catalog[2]] })).toBe(false);

      const permissionRequests: any[] = [];
      let allowManual = true;
      const host = new SkillBridgeHost(
        async (_sessionID, cwd) =>
          resolveOpenCodeSkills([{ id: "advertised-skill", description: "Visible skill" }], cwd, {
            skillApi: { list: async () => catalog },
          }),
        {
          skillApi: { list: async () => ({ data: catalog }) },
          permission: {
            assert: async (req) => {
              permissionRequests.push(req);
              if (!allowManual) throw new Error("denied by agent policy");
            },
          },
          getSessionAgent: (sessionID) => (sessionID === "ses_manual" ? "plan" : undefined),
        },
      );

      try {
        const server = await host.buildMcpServer("ses_manual", root);
        const token = server!.headers[0].value.replace(/^Bearer /, "");

        // list omits autoinvoke: false skill
        const listRes = await callMcpRpc(server!.url, token, "tools/call", { name: "list", arguments: {} });
        const listPayload = JSON.parse(listRes.body.result.content[0].text);
        expect(listPayload.skills.map((s: any) => s.id)).toEqual(["advertised-skill"]);

        // Explicit load by name succeeds after permission.assert approves canonical skill.id
        const loadManual = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "Deploy Prod" },
        });
        expect(loadManual.body.result.isError).toBeUndefined();
        expect(loadManual.body.result.content[0].text).toContain('<skill_content id="deploy-prod">');
        expect(loadManual.body.result.content[0].text).toContain("<file>references/checklist.md</file>");
        expect(loadManual.body.result.content[0].text).not.toContain(".env");
        expect(permissionRequests).toHaveLength(1);
        expect(permissionRequests[0]).toMatchObject({
          sessionID: "ses_manual",
          agent: "plan",
          action: "skill",
          resources: ["deploy-prod"],
        });

        // Companion file read works with scrubbing and enforces traversal / sensitive-path checks
        const compOk = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "deploy-prod", file: "references/checklist.md" },
        });
        expect(compOk.body.result.isError).toBeUndefined();
        expect(compOk.body.result.content[0].text).toContain("Checklist token=[REDACTED]");

        const compTraversal = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "deploy-prod", file: "../../../outside.txt" },
        });
        expect(compTraversal.body.result.isError).toBe(true);

        const compSensitive = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "deploy-prod", file: ".env" },
        });
        expect(compSensitive.body.result.isError).toBe(true);

        // Non-advertised skill with autoinvoke !== false does NOT fall back or prompt
        const beforeDeniedAuto = permissionRequests.length;
        const deniedAuto = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "denied-auto-skill" },
        });
        expect(deniedAuto.body.result.isError).toBe(true);
        expect(deniedAuto.body.result.content[0].text).toContain("not available in this session");
        expect(permissionRequests.length).toBe(beforeDeniedAuto);

        // Fails closed when permission.assert rejects
        allowManual = false;
        const rejected = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "deploy-prod" },
        });
        expect(rejected.body.result.isError).toBe(true);
        expect(rejected.body.result.content[0].text).toContain("was not approved");
        expect(rejected.body.result.content[0].text).not.toContain("Run carefully");
      } finally {
        await host.dispose();
      }

      // Fails closed when permission.assert is unavailable
      const noPermHost = new SkillBridgeHost(() => [], {
        skillApi: { list: async () => catalog },
      });
      try {
        const server = await noPermHost.buildMcpServer("ses_noperm", root);
        const token = server!.headers[0].value.replace(/^Bearer /, "");
        const blocked = await callMcpRpc(server!.url, token, "tools/call", {
          name: "load",
          arguments: { id: "deploy-prod" },
        });
        expect(blocked.body.result.isError).toBe(true);
        expect(blocked.body.result.content[0].text).toContain("permission verification is unavailable");
        expect(blocked.body.result.content[0].text).not.toContain("Run carefully");
      } finally {
        await noPermHost.dispose();
      }
    });
  });

  test("AgySessionBridge attaches opencode-skill for manual-only skills and verifies permission on load", async () => {
    await withTempDir("agy-bridge-manual-skill-", async (root) => {
      const asserted: any[] = [];
      let capturedMcpServers: any[] = [];
      const ctx: any = {
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        permission: {
          assert: async (req: any) => {
            asserted.push(req);
          },
        },
        session: { get: async () => ({ agent: "plan", location: { directory: root } }), setTitle: async () => {} },
        skill: {
          list: async () => [
            {
              id: "manual-only",
              name: "Manual Only",
              description: "Loaded only on explicit request",
              autoinvoke: false,
              content: "Manual body content",
            },
          ],
        },
      };

      const bridge = new AgySessionBridge(ctx, root, {
        disableHandover: true,
        codeMode: { enabled: false },
        worktrees: false,
        createProc: (opts: any) => {
          capturedMcpServers = opts.mcpServers ?? [];
          return {
            isClosed: false,
            agentVersion: "0.0.0-test",
            initialize: async () => ({ agentInfo: { version: "0.0.0-test" } }),
            supportsEmbeddedContext: () => false,
            supportsImage: () => false,
            supportsResumeSession: () => false,
            supportsForkSession: () => false,
            supportsCloseSession: () => false,
            authenticateIfConfigured: async () => false,
            withAuthRetry: async (fn: () => Promise<any>) => fn(),
            newSession: async () => ({ sessionId: "acp_manual_only", models: { currentModelId: "gemini-3-pro" } }),
            setMcpServers: (servers: any[]) => {
              capturedMcpServers = servers;
            },
            dispose: async () => {},
          } as any;
        },
      });
      try {
        const session = (bridge as any).getOrCreateSession("ses_manual_only");
        session.agent = "plan";
        // No openCodeSkills advertised in core/skill-guidance, only an autoinvoke: false skill in ctx.skill.list()
        await (bridge as any).ensureAcpSession(session, "gemini-3-pro");
        expect(session.skillBridgeDesired).toBe(true);
        expect(session.skillBridgeAttached).toBe(true);
        const skillServer = capturedMcpServers.find((s: any) => s.name === "opencode-skill");
        expect(skillServer).toBeDefined();
        const token = skillServer.headers[0].value.replace(/^Bearer /, "");

        const listRes = await callMcpRpc(skillServer.url, token, "tools/call", { name: "list", arguments: {} });
        expect(JSON.parse(listRes.body.result.content[0].text)).toEqual({ skills: [] });

        const loadRes = await callMcpRpc(skillServer.url, token, "tools/call", {
          name: "load",
          arguments: { id: "manual-only" },
        });
        expect(loadRes.body.result.isError).toBeUndefined();
        expect(loadRes.body.result.content[0].text).toContain("Manual body content");
        expect(asserted).toHaveLength(1);
        expect(asserted[0]).toMatchObject({
          sessionID: "ses_manual_only",
          agent: "plan",
          action: "skill",
          resources: ["manual-only"],
        });
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });
});

describe("session-bridge lazy MCP unwrap, permissions, and status", () => {
  test("unwrapLazyMcpToolCall unwraps call_mcp_tool and leaves non-wrapper calls unchanged", () => {
    expect(
      unwrapLazyMcpToolCall("call_mcp_tool", {
        ServerName: "opencode-skill",
        ToolName: "load",
        Arguments: { id: "py-run" },
      }),
    ).toEqual({
      effectiveName: "mcp_opencode-skill_load",
      effectiveInput: { id: "py-run" },
      unwrapped: true,
    });

    expect(unwrapLazyMcpToolCall("read_file", { Path: "README.md" })).toEqual({
      effectiveName: "read_file",
      effectiveInput: { Path: "README.md" },
      unwrapped: false,
    });
  });

  test("handleAcpUpdate, handlePermissionRequest, and getStatusSummary handle lazy MCP and per-session skill status", async () => {
    await withTempDir("agy-bridge-skill-", async (root) => {
      const asserted: any[] = [];
      const ctx: any = {
        storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
        permission: {
          assert: async (req: any) => {
            asserted.push(req);
          },
        },
        session: { get: async () => ({}), setTitle: async () => {} },
      };

      const bridge = new AgySessionBridge(ctx, root, { disableHandover: true, codeMode: { enabled: false } });
      try {
        const session = (bridge as any).getOrCreateSession("ses_bridge_test");
        session.openCodeSkills = [{ id: "onedrive-share", description: "Share link" }];
        session.resolvedOpenCodeSkills = [
          { id: "onedrive-share", name: "OneDrive share link", description: "Share link", content: "body" },
        ];
        session.skillBridgeDesired = true;
        session.skillBridgeAttached = true;

        // Per-session status shows attached count
        expect(bridge.getStatusSummary("ses_bridge_test")).toMatch(/Skills\s+attached \(1\)/);

        session.skillBridgeAttached = false;
        expect(bridge.getStatusSummary("ses_bridge_test")).toMatch(/Skills\s+detached \(1\)/);

        session.openCodeSkills = undefined;
        session.resolvedOpenCodeSkills = undefined;
        session.skillBridgeDesired = false;
        expect(bridge.getStatusSummary("ses_bridge_test")).toMatch(/Skills\s+none/);

        // Restore skills for permission and update checks
        session.openCodeSkills = [{ id: "onedrive-share", description: "Share link" }];
        session.resolvedOpenCodeSkills = [
          { id: "onedrive-share", name: "OneDrive share link", description: "Share link", content: "body" },
        ];

        await (bridge as any).handlePermissionRequest(session, {
          sessionId: "acp_1",
          toolCall: {
            toolCallId: "p1",
            name: "call_mcp_tool",
            title: "Run call_mcp_tool",
            rawInput: {
              ServerName: "code",
              ToolName: "execute",
              Arguments: { code: "return 'DO_NOT_LEAK';" },
            },
          },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        });

        await (bridge as any).handlePermissionRequest(session, {
          sessionId: "acp_1",
          toolCall: {
            toolCallId: "p2",
            name: "call_mcp_tool",
            title: "Run call_mcp_tool",
            rawInput: {
              ServerName: "opencode-skill",
              ToolName: "load",
              Arguments: { id: "OneDrive share link" },
            },
          },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        });

        await (bridge as any).handlePermissionRequest(session, {
          sessionId: "acp_1",
          toolCall: {
            toolCallId: "p3",
            name: "call_mcp_tool",
            title: "Run call_mcp_tool",
            rawInput: {
              ServerName: "opencode-skill",
              ToolName: "list",
              Arguments: {},
            },
          },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        });

        expect(asserted.length).toBe(3);
        expect(asserted[0].action).toBe("antigravity.opencode_execute");
        expect(asserted[0].resources).toEqual([root]);
        expect(asserted[0].save).toEqual([root]);
        expect(asserted[0].metadata.readOnly).toBe(true);
        expect(asserted[0].metadata.rawInput).toBeUndefined();

        expect(asserted[1].action).toBe("skill");
        expect(asserted[1].resources).toEqual(["onedrive-share"]);
        expect(asserted[1].save).toEqual(["onedrive-share"]);
        expect(asserted[1].metadata.rawInput).toEqual({ id: "OneDrive share link" });

        expect(asserted[2].action).toBe("skill");
        expect(asserted[2].resources).toEqual(["list"]);
        expect(asserted[2].save).toEqual(["list"]);

        await (bridge as any).handlePermissionRequest(session, {
          sessionId: "acp_1",
          toolCall: {
            toolCallId: "p4",
            name: "call_mcp_tool",
            title: "Run call_mcp_tool",
            rawInput: {
              ServerName: "opencode-skill",
              ToolName: "load",
              Arguments: { id: "OneDrive share link" },
            },
          },
          options: [
            {
              optionId: "allow_once",
              kind: "allow_once",
              name: "Allow once",
              _meta: { "agy.security.warning": "Security warning" },
            },
          ],
        });
        expect(asserted[3].action).toBe("skill");
        expect(asserted[3].resources).toEqual(["onedrive-share"]);
        expect("save" in asserted[3]).toBe(false);

        // handleAcpUpdate unwraps lazy MCP tool names and inputs
        const emitted: any[] = [];
        session.activeTurn = {
          controller: { enqueue: (part: any) => emitted.push(part) },
          closed: false,
          partSeq: 0,
          activeNativeTools: new Map(),
          emittedStepCallIds: new Set(),
          pendingStepCallIds: new Set(),
          resolvedQuestionsByCallId: new Map(),
          resolvedQuestionQueue: [],
          hasStreamedContent: false,
          trimNextTextLeadingNewlines: false,
          abortedOnApiError: false,
          sawToolUse: false,
        };

        (bridge as any).handleAcpUpdate(session, {
          sessionUpdate: "tool_call",
          toolCallId: "u1",
          name: "call_mcp_tool",
          title: "Run call_mcp_tool",
          rawInput: {
            ServerName: "opencode-skill",
            ToolName: "load",
            Arguments: { id: "onedrive-share", file: "references/guide.md" },
          },
        });
        (bridge as any).handleAcpUpdate(session, {
          sessionUpdate: "tool_call_update",
          toolCallId: "u1",
          status: "completed",
          title: "Run call_mcp_tool",
          rawOutput: "ok",
        });

        const startPart = emitted.find((p) => p.type === "tool-input-start");
        const callPart = emitted.find((p) => p.type === "tool-call");
        const resultPart = emitted.find((p) => p.type === "tool-result");
        expect(startPart?.toolName).toBe("skill");
        expect(startPart?.title).toBe("onedrive-share (references/guide.md)");
        expect(callPart?.toolName).toBe("skill");
        expect(JSON.parse(callPart?.input)).toEqual({ id: "onedrive-share", file: "references/guide.md" });
        expect(resultPart?.toolName).toBe("skill");
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });
});
