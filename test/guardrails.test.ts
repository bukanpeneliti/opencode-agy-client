import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CodeModeHost } from "../src/code-mode-host.js";
import { htmlToMarkdown, htmlToText, isPrivateAddress, isPrivateIpv4, isPrivateIpv6, normalizeGlobPattern } from "../src/code-mode-mcp.mjs";
import { buildCodeModeInstructionBlock, AgySessionBridge } from "../src/session-bridge.js";
import { hasSensitiveShellToken, isAgyCommand } from "../src/subagent-broker.js";

const octet = gen.int({ min: 0, max: 255 });
const ipv4 = gen.tuple(octet, octet, octet, octet);
const hexGroup = gen.int({ min: 0, max: 0xffff }).map((value) => value.toString(16));

const privateIpv4 = gen.oneOf(
  ipv4.map(([, b, c, d]) => `127.${b}.${c}.${d}`),
  ipv4.map(([, b, c, d]) => `10.${b}.${c}.${d}`),
  ipv4.map(([, b, c, d]) => `172.${16 + (b % 16)}.${c}.${d}`),
  ipv4.map(([a, b, c]) => `192.168.${a}.${b}`),
  ipv4.map(([a, b]) => `169.254.${a}.${b}`),
  ipv4.map(([, b, c, d]) => `100.${64 + (b % 64)}.${c}.${d}`),
  ipv4.map(([a, b, c]) => `0.${a}.${b}.${c}`),
  ipv4.map(([a, b, c, d]) => `${224 + (a % 32)}.${b}.${c}.${d}`),
);

const malformedIpv4 = gen.oneOf(
  gen.tuple(octet, octet, octet).map(([a, b, c]) => `${a}.${b}.${c}`),
  gen.tuple(octet, octet, octet, octet, octet).map(([a, b, c, d, e]) => `${a}.${b}.${c}.${d}.${e}`),
  gen.tuple(octet, octet, octet).map(([a, b, c]) => `x.${a}.${b}.${c}`),
  gen.tuple(octet, octet, octet).map(([a, b, c]) => `${a}.${b}.${c}.${256 + (a % 744)}`),
);

const publicIpv4 = gen
  .tuple(gen.int({ min: 1, max: 254 }), gen.constantFrom("1.1.1", "8.8.8", "93.184.216"))
  .map(([d, base]) => `${base}.${d}`);

const ipv4Case = gen.oneOf(
  privateIpv4.map((ip) => ({ ip, expected: true })),
  malformedIpv4.map((ip) => ({ ip, expected: true })),
  publicIpv4.map((ip) => ({ ip, expected: false })),
);

propTest(
  "isPrivateIpv4 classifies private, reserved, malformed, and public IPv4 addresses",
  property(ipv4Case, ({ ip, expected }) => {
    expect(isPrivateIpv4(ip)).toBe(expected);
    if (!expected) expect(isPrivateAddress(ip)).toBe(false);
  }),
);

const privateIpv6 = gen.oneOf(
  gen.constant("::"),
  gen.constant("::1"),
  hexGroup.map((h) => `fe80::${h}`),
  hexGroup.map((h) => `fc00::${h}`),
  hexGroup.map((h) => `fd12::${h}`),
  hexGroup.map((h) => `ff02::${h}`),
  hexGroup.map((h) => `2001:db8::${h}`),
  gen.int({ min: 0, max: 255 }).map((d) => `::ffff:127.0.0.${d}`),
  gen.int({ min: 0, max: 255 }).map((d) => `::ffff:10.0.0.${d}`),
  gen.constant("::ffff:7f00:1"),
);

const overfullIpv6 = gen.int({ min: 3, max: 6 }).flatMap((headCount) =>
  gen
    .array(hexGroup, { minLength: headCount, maxLength: headCount })
    .flatMap((head) =>
      gen
        .array(hexGroup, { minLength: 9 - headCount, maxLength: 6 })
        .map((tail) => `${head.join(":")}::${tail.join(":")}`),
    ),
);

const malformedIpv6 = gen.oneOf(
  gen.tuple(hexGroup, hexGroup).map(([a, b]) => `${a}::${b}::1`),
  gen.constantFrom("zz::1", "fe80::gggg", "12345::1", "::ffff:1.2.3.999"),
  overfullIpv6,
);

const publicIpv6 = gen.int({ min: 1, max: 255 }).map((h) => `2606:4700:4700::${h.toString(16)}`);

const ipv6Case = gen.oneOf(
  privateIpv6.map((addr) => ({ addr, expected: true })),
  malformedIpv6.map((addr) => ({ addr, expected: true })),
  publicIpv6.map((addr) => ({ addr, expected: false })),
);

propTest(
  "isPrivateIpv6 fails closed on private, IPv4-mapped private, and malformed IPv6 addresses without throwing",
  property(ipv6Case, ({ addr, expected }) => {
    expect(() => isPrivateIpv6(addr)).not.toThrow();
    expect(isPrivateIpv6(addr)).toBe(expected);
  }).example([{ addr: "0:0:0::0:0:0:0:0:0", expected: true }]),
);

const agyCommand = gen
  .tuple(
    gen.constantFrom("", "echo ok && ", "ls | ", "cmd; "),
    gen.constantFrom("", "C:\\bin\\", "/usr/local/bin/"),
    gen.constantFrom("agy", "agy.exe"),
    gen.constantFrom("", " --help", " run", " status"),
  )
  .map(([prefix, dir, binary, args]) => `${prefix}${dir}${binary}${args}`);

const agyCase = gen.oneOf(
  agyCommand.map((command) => ({ command, expected: true })),
  gen
    .constantFrom("git status", "ls -la", "bun test", "echo strategy")
    .map((command) => ({ command, expected: false })),
);

propTest(
  "isAgyCommand detects agy invocations across prefixes, separators, and suffixes",
  property(agyCase, ({ command, expected }) => {
    expect(isAgyCommand(command)).toBe(expected);
  }),
);

const sensitiveCommand = gen
  .tuple(
    gen.constantFrom("cat ", "type ", "echo ", "env FOO="),
    gen.constantFrom("", '"', "'"),
    gen.constantFrom(".env", ".ssh/id_rsa", "dir/credentials.json", "/etc/passwd"),
  )
  .map(([prefix, quote, path]) => `${prefix}${quote}${path}${quote}`);

const shellCase = gen.oneOf(
  sensitiveCommand.map((command) => ({ command, expected: true })),
  gen
    .constantFrom("cat src/index.ts", "ls src", "cat .env.example")
    .map((command) => ({ command, expected: false })),
);

propTest(
  "hasSensitiveShellToken blocks sensitive paths across quotes and assignments",
  property(shellCase, ({ command, expected }) => {
    expect(hasSensitiveShellToken(command)).toBe(expected);
  }),
);

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

async function callCodeModeRpc(
  server: { readonly url: string; readonly headers: readonly { readonly name: string; readonly value: string }[] },
  method: string,
  params?: unknown,
) {
  const token = server.headers[0]!.value.replace(/^Bearer /, "");
  const res = await fetch(server.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

describe("Code Mode webfetch htmlToMarkdown", () => {
  test("converts headings, links, code blocks, lists, blockquotes, tables, and strips scripts/unsafe links", () => {
    const html = `
      <!doctype html>
      <html>
        <head><title>Ignored Head</title><style>body{color:red}</style></head>
        <body>
          <!-- secret comment -->
          <script>alert("xss")</script>
          <h1>Guide &amp; API</h1>
          <p>Read <a href="/docs/tools">the docs</a>, <a href="javascript:alert(1)">bad link</a>, and <strong>bold</strong> <em>text</em> with <code>npm test</code>.</p>
          <pre><code class="language-ts">const x = 1 &lt; 2;\n</code></pre>
          <ul><li>First item</li><li>Second<br/>line</li></ul>
          <ol><li>Step A</li><li>Step B</li></ol>
          <blockquote><p>Quoted note</p></blockquote>
          <table><tr><th>Key</th><th>Value</th></tr><tr><td>a</td><td>b</td></tr></table>
        </body>
      </html>
    `;
    const md = htmlToMarkdown(html, "https://example.com/start/index.html");
    expect(md).not.toContain("Ignored Head");
    expect(md).not.toContain("alert(");
    expect(md).not.toContain("secret comment");
    expect(md).toContain("# Guide & API");
    expect(md).toContain("[the docs](https://example.com/docs/tools)");
    expect(md).toContain("bad link");
    expect(md).not.toContain("javascript:");
    expect(md).toContain("**bold** *text*");
    expect(md).toContain("`npm test`");
    expect(md).toContain("```ts\nconst x = 1 < 2;\n```");
    expect(md).toContain("- First item\n- Second\n  line");
    expect(md).toContain("1. Step A\n2. Step B");
    expect(md).toContain("> Quoted note");
    expect(md).toContain("| Key | Value |\n| --- | --- |\n| a | b |");

    const plain = htmlToText("<h1>Title</h1><p>Hello &amp; world</p>");
    expect(plain).toBe("Title\nHello & world");
  });
});

describe("Code Mode tools.opencode.websearch", () => {
  test("stays hidden when disabled by config, without providers, or without permission.assert", async () => {
    await withTempDir("agy-cm-ws-hidden-", async (root) => {
      const disabledHost = new CodeModeHost(root, { enabled: true }, () => [], {
        config: { get: async () => ({ data: { websearch: false } }) },
        websearch: {
          providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }] }),
          query: async () => ({ data: { providerID: "tavily", results: [] } }),
        },
        permission: { assert: async () => {} },
      });
      const emptyHost = new CodeModeHost(root, { enabled: true }, () => [], {
        config: { get: async () => ({ data: {} }) },
        websearch: {
          providers: async () => ({ data: [] }),
          query: async () => ({ data: { providerID: "tavily", results: [] } }),
        },
        permission: { assert: async () => {} },
      });
      const noPermHost = new CodeModeHost(root, { enabled: true }, () => [], {
        config: { get: async () => ({ data: {} }) },
        websearch: {
          providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }] }),
          query: async () => ({ data: { providerID: "tavily", results: [] } }),
        },
      });
      try {
        expect(await disabledHost.refreshWebsearchState(root)).toBe(false);
        expect(disabledHost.getOpenCodeToolNames()).not.toContain("websearch");

        expect(await emptyHost.refreshWebsearchState(root)).toBe(false);
        expect(emptyHost.getOpenCodeToolNames()).not.toContain("websearch");

        expect(await noPermHost.refreshWebsearchState(root)).toBe(false);
        expect(noPermHost.getOpenCodeToolNames()).not.toContain("websearch");
      } finally {
        await Promise.all([disabledHost.dispose(), emptyHost.dispose(), noPermHost.dispose()]);
      }
    });
  });

  test("executes via code:execute with websearch permission check, providerID forwarding, secret scrubbing, and snippet capping", async () => {
    await withTempDir("agy-cm-ws-active-", async (root) => {
      const asserted: any[] = [];
      const queried: any[] = [];
      let deny = false;
      const host = new CodeModeHost(
        root,
        { enabled: true },
        () => [],
        {
          config: { get: async () => ({ data: { websearch: { provider: "tavily" } } }) },
          websearch: {
            providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }, { id: "exa", name: "Exa" }] }),
            query: async (input) => {
              queried.push(input);
              return {
                data: {
                  providerID: input.providerID ?? "tavily",
                  results: [
                    {
                      url: "https://example.com/a",
                      title: "Result A",
                      content: `Secret sk-ant-api03-1234567890abcdef1234567890abcdef and ${"x".repeat(300)}`,
                      time: { published: 1700000000 },
                    },
                    {
                      url: "https://example.com/b",
                      title: "Result B",
                      content: "Second item",
                      time: {},
                    },
                  ],
                },
              };
            },
          },
          permission: {
            assert: async (input) => {
              asserted.push(input);
              if (deny) throw new Error("Permission denied for websearch");
            },
          },
        },
        () => "build",
      );
      try {
        const server = await host.buildMcpServer("sess-ws-1", root);
        expect(server).toBeDefined();
        expect(host.getOpenCodeToolNames()).toContain("websearch");

        const instructions = buildCodeModeInstructionBlock([], host.getOpenCodeToolNames());
        expect(instructions).toContain("tools.opencode.websearch");
        expect(instructions).toContain("native search_web");

        const init = await callCodeModeRpc(server!, "initialize", {});
        expect(init.result.instructions).toContain("tools.opencode.websearch");
        const listed = await callCodeModeRpc(server!, "tools/list", {});
        expect(listed.result.tools[0].description).toContain('format?: "markdown" | "text" | "raw" | "json"');

        const okCall = await callCodeModeRpc(server!, "tools/call", {
          name: "execute",
          arguments: {
            code: `
              const found = await search({ namespace: "opencode", tool: "websearch" });
              const res = await tools.opencode.websearch({ query: "bun release notes", providerID: "exa", limit: 1, maxContentChars: 120 });
              return { foundCount: found.length, res };
            `,
          },
        });
        expect(okCall.result.isError).not.toBe(true);
        const parsed = JSON.parse(okCall.result.content[0].text).result;
        expect(parsed.foundCount).toBe(1);
        expect(parsed.res.providerID).toBe("exa");
        expect(parsed.res.results).toHaveLength(1);
        expect(parsed.res.results[0].url).toBe("https://example.com/a");
        expect(parsed.res.results[0].published).toBe(1700000000);
        expect(parsed.res.results[0].truncated).toBe(true);
        expect(parsed.res.results[0].content.length).toBeLessThanOrEqual(120);
        expect(parsed.res.results[0].content).not.toContain("sk-ant-api03");
        expect(asserted[0]).toMatchObject({
          sessionID: "sess-ws-1",
          agent: "build",
          action: "websearch",
          resources: ["bun release notes"],
        });
        expect(queried[0]).toMatchObject({ query: "bun release notes", providerID: "exa" });

        deny = true;
        const deniedCall = await callCodeModeRpc(server!, "tools/call", {
          name: "execute",
          arguments: { code: `return await tools.opencode.websearch({ query: "blocked query" });` },
        });
        expect(deniedCall.result.isError).toBe(true);
        expect(deniedCall.result.content[0].text).toContain("Permission denied for websearch");
        expect(queried).toHaveLength(1);

        const badFormat = await callCodeModeRpc(server!, "tools/call", {
          name: "execute",
          arguments: { code: `return await tools.webfetch({ url: "https://example.com", format: "xml" });` },
        });
        expect(badFormat.result.isError).toBe(true);
        expect(badFormat.result.content[0].text).toContain("format must be one of 'markdown', 'text', 'raw', or 'json'");
      } finally {
        await host.dispose();
      }
    });
  });
});

interface ReloadTestStorage {
  readonly data: Map<string, unknown>;
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

function createReloadTestStorage(): ReloadTestStorage {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
  };
}

function createReloadTestBridge(options: {
  readonly directory: string;
  readonly storage: ReloadTestStorage;
  readonly session: Record<string, unknown>;
  readonly resolveSessionProviderID?: (sessionID: string) => Promise<string | undefined>;
}): AgySessionBridge {
  const ctx = {
    location: { directory: options.directory, project: { id: "proj_reload" } },
    storage: options.storage,
    permission: { assert: async () => {} },
    provider: { reload: async () => {} },
    session: options.session,
  } as any;
  return new AgySessionBridge(ctx, options.directory, {
    disableHandover: true,
    codeMode: { enabled: false },
    skills: false,
    worktrees: false,
    ...(options.resolveSessionProviderID ? { resolveSessionProviderID: options.resolveSessionProviderID } : {}),
  } as any);
}

function markInterruptedTurn(bridge: AgySessionBridge, sessionID: string): void {
  const session = (bridge as any).getOrCreateSession(sessionID);
  session.activeTurn = {
    modelID: "gemini-3-pro-preview",
    partSeq: 0,
    activeNativeTools: new Map(),
    emittedStepCallIds: new Set(),
    pendingStepCallIds: new Set(),
    resolvedQuestionsByCallId: new Map(),
    resolvedQuestionQueue: [],
    hasStreamedContent: false,
  };
}

const RELOAD_RESUME_PROMPT = "[OpenCode plugin reloaded; continue from where you left off.]";
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("AgySessionBridge reload auto-resume", () => {
  test("isolates interrupted turn records by location and leaves foreign records intact", async () => {
    await withTempDir("agy-reload-location-", async (root) => {
      const dirA = path.join(root, "a");
      const dirB = path.join(root, "b");
      fs.mkdirSync(dirA);
      fs.mkdirSync(dirB);
      const storage = createReloadTestStorage();
      const synthetic: any[] = [];
      const session = {
        get: async ({ sessionID }: any) => ({ data: { id: sessionID, model: { providerID: "agy-client" } } }),
        wait: async () => {},
        synthetic: async (input: any) => {
          synthetic.push(input);
        },
      };

      const owner = createReloadTestBridge({ directory: dirA, storage, session });
      markInterruptedTurn(owner, "ses_loc");
      await owner.disposeAll({ allowHandover: false });
      expect(storage.data.size).toBe(1);

      const foreign = createReloadTestBridge({ directory: dirB, storage, session });
      await foreign.resumeInterruptedTurns();
      expect(synthetic).toHaveLength(0);
      expect(storage.data.size).toBe(1);
      await foreign.disposeAll({ allowHandover: false });

      const ownerReloaded = createReloadTestBridge({ directory: dirA, storage, session });
      await ownerReloaded.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_loc"]);
      expect(storage.data.size).toBe(0);
      await ownerReloaded.disposeAll({ allowHandover: false });
    });
  });

  test("claims only matching sessions from a legacy unscoped interrupted-turns record", async () => {
    await withTempDir("agy-reload-legacy-", async (root) => {
      const dirA = path.join(root, "a");
      const dirB = path.join(root, "b");
      fs.mkdirSync(dirA);
      fs.mkdirSync(dirB);
      const storage = createReloadTestStorage();
      const legacyKey = "opencode-agy-client:interrupted-turns";
      storage.data.set(legacyKey, { savedAt: Date.now(), sessions: ["ses_legacy_a", "ses_legacy_b"] });
      const synthetic: any[] = [];
      const locations: Record<string, string> = { ses_legacy_a: dirA, ses_legacy_b: dirB };
      const session = {
        get: async ({ sessionID }: any) => ({
          data: { id: sessionID, model: { providerID: "agy-client" }, location: { directory: locations[sessionID] } },
        }),
        wait: async () => {},
        synthetic: async (input: any) => {
          synthetic.push(input);
        },
      };

      const bridgeA = createReloadTestBridge({ directory: dirA, storage, session });
      await bridgeA.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_legacy_a"]);
      expect(storage.data.get(legacyKey)).toEqual({ savedAt: expect.any(Number), sessions: ["ses_legacy_b"] });
      await bridgeA.disposeAll({ allowHandover: false });

      const bridgeB = createReloadTestBridge({ directory: dirB, storage, session });
      await bridgeB.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_legacy_a", "ses_legacy_b"]);
      expect(storage.data.has(legacyKey)).toBe(false);
      await bridgeB.disposeAll({ allowHandover: false });
    });
  });

  test("keeps the record when a second reload disposes during a pending settle wait", async () => {
    await withTempDir("agy-reload-rapid-", async (root) => {
      const directory = path.join(root, "loc");
      fs.mkdirSync(directory);
      const storage = createReloadTestStorage();
      const synthetic: any[] = [];
      let blockWait = true;
      let signalWaitStarted: () => void = () => {};
      const waitStarted = new Promise<void>((resolve) => {
        signalWaitStarted = resolve;
      });
      const session = {
        get: async ({ sessionID }: any) => ({ data: { id: sessionID, model: { providerID: "agy-client" } } }),
        wait: async () => {
          if (!blockWait) return;
          signalWaitStarted();
          await new Promise<void>(() => {});
        },
        synthetic: async (input: any) => {
          synthetic.push(input);
        },
      };

      const owner = createReloadTestBridge({ directory, storage, session });
      markInterruptedTurn(owner, "ses_rapid");
      await owner.disposeAll({ allowHandover: false });

      const reloading = createReloadTestBridge({ directory, storage, session });
      const resume = reloading.resumeInterruptedTurns({ jitterMaxMs: 0 });
      await Promise.race([waitStarted, delay(50)]);
      await reloading.disposeAll({ allowHandover: false });
      await resume;
      expect(synthetic).toHaveLength(0);
      expect(storage.data.size).toBe(1);

      blockWait = false;
      const third = createReloadTestBridge({ directory, storage, session });
      await third.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_rapid"]);
      expect(storage.data.size).toBe(0);
      await third.disposeAll({ allowHandover: false });
    });
  });

  test("waits for the session to settle before queueing the synthetic resume", async () => {
    await withTempDir("agy-reload-order-", async (root) => {
      const directory = path.join(root, "loc");
      fs.mkdirSync(directory);
      const storage = createReloadTestStorage();
      const events: string[] = [];
      const synthetic: any[] = [];
      const session = {
        get: async ({ sessionID }: any) => ({ data: { id: sessionID, model: { providerID: "agy-client" } } }),
        wait: async () => {
          await delay(5);
          events.push("wait:resolved");
        },
        synthetic: async (input: any) => {
          events.push(`synthetic:${input.delivery ?? "none"}`);
          synthetic.push(input);
        },
      };

      const owner = createReloadTestBridge({ directory, storage, session });
      markInterruptedTurn(owner, "ses_idle");
      await owner.disposeAll({ allowHandover: false });

      const reloading = createReloadTestBridge({ directory, storage, session });
      await reloading.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(events).toEqual(["wait:resolved", "synthetic:queue"]);
      expect(synthetic[0]).toEqual({
        sessionID: "ses_idle",
        text: RELOAD_RESUME_PROMPT,
        description: "opencode-agy-client reload resume",
        delivery: "queue",
        resume: true,
      });
      expect(storage.data.size).toBe(0);
      await reloading.disposeAll({ allowHandover: false });
    });
  });

  test("retries a transient synthetic failure and clears the record on success", async () => {
    await withTempDir("agy-reload-retry-", async (root) => {
      const directory = path.join(root, "loc");
      fs.mkdirSync(directory);
      const storage = createReloadTestStorage();
      const synthetic: any[] = [];
      let attempts = 0;
      const session = {
        get: async ({ sessionID }: any) => ({ data: { id: sessionID, model: { providerID: "agy-client" } } }),
        wait: async () => {},
        synthetic: async (input: any) => {
          attempts += 1;
          if (attempts === 1) throw new Error("transient delivery failure");
          synthetic.push(input);
        },
      };

      const owner = createReloadTestBridge({ directory, storage, session });
      markInterruptedTurn(owner, "ses_retry");
      await owner.disposeAll({ allowHandover: false });

      const reloading = createReloadTestBridge({ directory, storage, session });
      await reloading.resumeInterruptedTurns({ retryDelaysMs: [5], jitterMaxMs: 0 });
      expect(attempts).toBe(2);
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_retry"]);
      expect(storage.data.size).toBe(0);
      expect(reloading.getStartupWarnings()).toHaveLength(0);
      await reloading.disposeAll({ allowHandover: false });
    });
  });

  test("records a startup warning and clears the record when retries are exhausted", async () => {
    await withTempDir("agy-reload-exhausted-", async (root) => {
      const directory = path.join(root, "loc");
      fs.mkdirSync(directory);
      const storage = createReloadTestStorage();
      let attempts = 0;
      const session = {
        get: async ({ sessionID }: any) => ({ data: { id: sessionID, model: { providerID: "agy-client" } } }),
        wait: async () => {},
        synthetic: async () => {
          attempts += 1;
          throw new Error("permanent delivery failure");
        },
      };

      const owner = createReloadTestBridge({ directory, storage, session });
      markInterruptedTurn(owner, "ses_exhaust");
      await owner.disposeAll({ allowHandover: false });

      const reloading = createReloadTestBridge({ directory, storage, session });
      await reloading.resumeInterruptedTurns({ retryDelaysMs: [1, 1], jitterMaxMs: 0 });
      expect(attempts).toBe(3);
      const warnings = reloading.getStartupWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0].category).toBe("reload resume");
      expect(warnings[0].message).toContain("ses_exhaust");
      expect(warnings[0].message).toContain("permanent delivery failure");
      expect(storage.data.size).toBe(0);
      expect(reloading.getStatusSummary()).toContain("reload resume");
      await reloading.disposeAll({ allowHandover: false });
    });
  });

  test("resumes an agent-inherited agy-client session that has no model field", async () => {
    await withTempDir("agy-reload-agent-", async (root) => {
      const directory = path.join(root, "loc");
      fs.mkdirSync(directory);
      const storage = createReloadTestStorage();
      const synthetic: any[] = [];
      const resolved: string[] = [];
      const session = {
        get: async ({ sessionID }: any) => ({ data: { id: sessionID, agent: "build" } }),
        wait: async () => {},
        synthetic: async (input: any) => {
          synthetic.push(input);
        },
      };

      const owner = createReloadTestBridge({ directory, storage, session });
      markInterruptedTurn(owner, "ses_agent");
      await owner.disposeAll({ allowHandover: false });

      const reloading = createReloadTestBridge({
        directory,
        storage,
        session,
        resolveSessionProviderID: async (sessionID) => {
          resolved.push(sessionID);
          return "agy-client";
        },
      });
      await reloading.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(resolved).toEqual(["ses_agent"]);
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_agent"]);
      expect(storage.data.size).toBe(0);
      await reloading.disposeAll({ allowHandover: false });
    });
  });
});
