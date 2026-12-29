import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import { Host, Runtime } from "psychoscript";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  DiagnosticError,
  createGlobPrecheck,
  executeCodeModeScript,
  fetchTool,
  htmlToMarkdown,
  htmlToText,
  isPrivateAddress,
  normalizeGlobPattern,
  readLimitedResponseBody,
  readLimitedResponseBytes,
  requestPinnedTarget,
  resolvePinnedTarget,
  scanReadLineWindow,
  scrubJsonValue,
  webfetchTool,
} from "../src/code-mode-mcp.mjs";
import { scrubSecrets } from "../src/security.mjs";
import { CODE_MODE_PLUGIN_TOOL_TARGET, resolveCodeModeRuntimeDiagnostic } from "../src/code-mode-config.js";
import { withCodeModeHostSession, withTempDir } from "./helpers/mcp-harness.js";

const safeSegment = gen.constantFrom("src", "lib", "*.ts", "*.md", "a b", "file.txt", "sub", "**");

const validGlobCase = gen
  .tuple(
    gen.array(safeSegment, { minLength: 1, maxLength: 4 }),
    gen.constantFrom("/", "\\"),
    gen.bool(),
    gen.constantFrom("", " ", "\t", "  "),
  )
  .map(([parts, sep, dotPrefix, pad]) => {
    const body = parts.join(sep);
    const raw = pad + (dotPrefix ? "./" + body : body) + pad;
    const normalized = parts.join("/").replace(/\\/g, "/");
    const expected = normalized.includes("/") ? normalized : "**/" + normalized;
    return { kind: "valid", raw, expected };
  });

const invalidGlobCase = gen.oneOf(
  gen.array(gen.constantFrom("src", "lib", "*.ts"), { minLength: 0, maxLength: 3 }).map((parts) => {
    const all = [...parts.slice(0, 1), "..", ...parts.slice(1)];
    return { kind: "throw", raw: all.join("/"), contains: ".." };
  }),
  gen.array(gen.constantFrom("src", "lib", "*.ts"), { minLength: 1, maxLength: 3 }).map((parts) => ({ kind: "throw", raw: "/" + parts.join("/"), contains: "relative" })),
  gen
    .tuple(gen.constantFrom("C", "D", "z"), gen.array(gen.constantFrom("src", "*.ts"), { minLength: 1, maxLength: 2 }), gen.constantFrom("/", "\\"))
    .map(([drive, parts, sep]) => ({ kind: "throw", raw: drive + ":" + sep + parts.join(sep), contains: "relative" })),
  gen.tuple(gen.int({ min: 4097, max: 4097 }), gen.constantFrom("a", "b", "*")).map(([length, ch]) => ({ kind: "throw", raw: ch.repeat(length), contains: "4096" })),
  gen.constantFrom("", "   ", "\t\n").map((raw) => ({ kind: "throw", raw, contains: "non-empty" })),
  gen.oneOf(gen.constant(null), gen.constant(undefined), gen.constant(42), gen.array(gen.constant("a"), { maxLength: 2 })).map((raw) => ({
    kind: "throw",
    raw,
    contains: "non-empty",
  })),
);

propTest(
  "normalizeGlobPattern normalizes relative separators and rejects traversal, absolute, oversized, and empty patterns",
  property(gen.oneOf(validGlobCase, invalidGlobCase), (item) => {
    if (item.kind === "valid") {
      const out = normalizeGlobPattern(item.raw);
      expect(out).toBe(item.expected);
      expect(out).not.toContain("\\");
      expect(out.startsWith("/")).toBe(false);
      expect(out.split("/")).not.toContain("..");
      expect(out).not.toMatch(/^[A-Za-z]:\//);
      expect(() => normalizeGlobPattern(out)).not.toThrow();
      expect(normalizeGlobPattern(out)).toBe(out);
    } else {
      let caught: unknown;
      try {
        normalizeGlobPattern(item.raw as any);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(String((caught as Error).message)).toContain(item.contains);
    }
  }),
);

const marker = gen.string({ charset: "alphanumeric", minLength: 1, maxLength: 8 });
const tagName = gen.constantFrom("script", "style", "head", "noscript", "template", "svg");

propTest(
  "htmlToMarkdown and htmlToText strip script/style/head payloads without leaking hidden text",
  property(marker, tagName, marker, (hiddenToken, tag, keptToken) => {
    const hidden = "hid" + hiddenToken;
    const kept = "vis" + keptToken;
    const hiddenHtml = tag === "head" ? "<head><title>" + hidden + "</title><style>x{}</style></head>" : "<" + tag + ">" + hidden + "</" + tag + ">";
    const html = "<p>" + kept + "</p>" + hiddenHtml + "<p>visible</p>";
    const md = htmlToMarkdown(html, "https://example.com/");
    expect(md).toContain(kept);
    expect(md).toContain("visible");
    expect(md).not.toContain(hidden);
    expect(md).not.toContain("<" + tag);
    const text = htmlToText(html);
    expect(text).toContain(kept);
    expect(text).toContain("visible");
    if (tag === "script" || tag === "style") expect(text).not.toContain(hidden);
    expect(text).not.toContain("<");
  }),
);

test("htmlToMarkdown attribute extraction is stable across repeated calls", () => {
  const html =
    '<p><a href="https://example.com/a?x=1">one</a> <img alt="pic" src="https://example.com/i.png"> <a href="/rel">two</a></p>' +
    '<pre><code class="language-ts">const x = 1;</code></pre>';
  const first = htmlToMarkdown(html, "https://example.com/base/");
  expect(first).toContain("[one](https://example.com/a?x=1)");
  expect(first).toContain("![pic](https://example.com/i.png)");
  expect(first).toContain("[two](https://example.com/rel)");
  expect(first).toContain("```ts");
  for (let i = 0; i < 5; i += 1) {
    expect(htmlToMarkdown(html, "https://example.com/base/")).toBe(first);
  }
});

const hrefCase = gen
  .tuple(
    gen.string({ charset: "alphanumeric", minLength: 3, maxLength: 8 }),
    gen.constantFrom(
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<b>x</b>",
      "vbscript:msgbox(1)",
      "https://example.com/a/b?x=1",
      "http://EXAMPLE.com/Path",
      "/relative/path",
      "../up.html",
      "#section-2",
      "mailto:user@example.com",
    ),
  )
  .map(([label, href]) => ({ label: "link" + label, href }));

propTest(
  "htmlToMarkdown filters unsafe link/image URLs and resolves safe relative links",
  property(hrefCase, ({ label, href }) => {
    const baseUrl = "https://base.example/dir/page.html";
    const md = htmlToMarkdown('<p>before <a href="' + href + '">' + label + '</a> after <img alt="pic" src="' + href + '"> end</p>', baseUrl);
    expect(md).toContain(label);
    expect(md).toContain("before");
    expect(md).toContain("after");
    let expectedHref: string | undefined;
    if (href.startsWith("#") || /^mailto:/i.test(href)) expectedHref = href.trim();
    else {
      try {
        const resolved = new URL(href.trim(), baseUrl);
        if (resolved.protocol === "http:" || resolved.protocol === "https:") expectedHref = resolved.href;
      } catch {
        expectedHref = undefined;
      }
    }
    if (expectedHref !== undefined) {
      expect(md).toContain(expectedHref);
      expect(md).toContain("](" + expectedHref + ")");
      expect(md).toContain("![pic](" + expectedHref + ")");
    } else {
      expect(md).not.toContain(href.trim());
      expect(md).not.toMatch(/javascript:/i);
      expect(md).not.toContain("data:");
      expect(md).not.toContain("vbscript:");
      expect(md).not.toContain("![pic]");
    }
  }),
);

const entityToken = gen.constantFrom("a", "&amp;", "&lt;", "&gt;", "&quot;", "&#39;", "&#x41;", "&#65;", "&ndash;", "&rarr;");
const entityDecoded: Record<string, string> = {
  a: "a",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#x41;": "A",
  "&#65;": "A",
  "&ndash;": "-",
  "&rarr;": "->",
};

propTest(
  "htmlToMarkdown and htmlToText decode named and numeric entities consistently",
  property(gen.array(entityToken, { minLength: 1, maxLength: 6 }), (tokens) => {
    const encoded = tokens.join("");
    const expected = tokens.map((token) => entityDecoded[token]).join("");
    const html = "<p>X" + encoded + "Y</p>";
    expect(htmlToMarkdown(html)).toContain(expected);
    expect(htmlToText(html)).toContain(expected);
    expect(htmlToText("<p>a&nbsp;b</p>")).toBe("a b");
  }),
);

propTest(
  "htmlToMarkdown neutralizes literal NUL placeholder tokens without unresolved sentinels or throws",
  property(marker, gen.constantFrom(0, 1, 2, 999), marker, (left, index, right) => {
    const literal = "\u0000MD" + index + "\u0000";
    const plain = htmlToMarkdown("<p>" + left + " " + literal + " " + right + "</p>");
    expect(plain).not.toContain("\u0000");
    expect(plain).toContain(left);
    expect(plain).toContain(right);
    const withBlock = htmlToMarkdown("<p>" + left + " " + literal + " " + right + "</p><pre>code" + left + "</pre>");
    expect(withBlock).not.toContain("\u0000");
    expect(withBlock).toContain(left);
    expect(withBlock).toContain(right);
    expect(withBlock).toContain("code" + left);
    const encodedLiteral = htmlToMarkdown("<p>" + left + " &#0;MD" + index + "&#0; " + right + "</p><pre>c</pre>");
    expect(encodedLiteral).not.toContain("\u0000");
    expect(encodedLiteral).toContain(left);
    expect(encodedLiteral).toContain(right);
  }),
);

const tableCell = gen.constantFrom("a", "b c", "x|y", "d&amp;e", "&#65;", "");
const tableDecode: Record<string, string> = {
  a: "a",
  "b c": "b c",
  "x|y": "x\\|y",
  "d&amp;e": "d&e",
  "&#65;": "A",
  "": "",
};

propTest(
  "htmlToMarkdown converts tables with padded rows and escaped pipes",
  property(
    gen.array(gen.array(tableCell, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 4 }),
    (rows) => {
      const html =
        "<table>" +
        rows
          .map((row, r) => "<tr>" + row.map((cell) => "<" + (r === 0 ? "th" : "td") + ">" + cell + "</" + (r === 0 ? "th" : "td") + ">").join("") + "</tr>")
          .join("") +
        "</table>";
      const md = htmlToMarkdown(html, "https://example.com/");
      const width = Math.max(...rows.map((row) => row.length));
      expect(md).toContain("| " + Array(width).fill("---").join(" | ") + " |");
      const tableLines = md.split("\n").filter((line) => line.startsWith("| "));
      expect(tableLines.length).toBe(rows.length + 1);
      for (const line of tableLines) {
        expect(line.endsWith(" |")).toBe(true);
      }
      for (const row of rows) {
        for (const cell of row) {
          const decoded = tableDecode[cell] ?? cell;
          if (decoded !== "") expect(md).toContain(decoded);
        }
      }
    },
  ),
);

test("isPrivateAddress classifies known ranges independently and fails closed on non-IP strings", () => {
  const privateAddresses = [
    "10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.1.255", "127.0.0.1", "127.1.2.3",
    "169.254.1.1", "100.64.0.1", "100.127.255.255", "0.0.0.0", "0.1.2.3", "192.0.0.1", "192.0.2.1", "192.88.99.1",
    "198.18.0.1", "198.19.255.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "::1", "::",
    "fe80::1", "fe80::ffff", "fc00::abcd", "fd12:3456::1", "ff02::1", "2001:db8::1", "2001:db8:85a3::8a2e:370:7334",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:192.168.1.7",
  ];
  const publicAddresses = [
    "8.8.8.8", "1.1.1.1", "93.184.216.34", "11.0.0.1", "172.32.0.1", "192.169.0.1", "100.128.0.1",
    "169.253.1.1", "198.20.0.1", "203.1.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8",
  ];
  const invalidInputs = ["999.1.1.1", "1.2.3", "not-an-ip", "", "12345::1", "fe80::gggg", "example.com", "256.0.0.1"];
  for (const addr of privateAddresses) expect(isPrivateAddress(addr)).toBe(true);
  for (const addr of publicAddresses) expect(isPrivateAddress(addr)).toBe(false);
  for (const addr of invalidInputs) expect(isPrivateAddress(addr)).toBe(true);
});

const resolvedUrlCase = gen.oneOf(
  gen.constantFrom("ftp://example.com/x", "file:///c:/x", "ws://example.com/x").map((raw) => ({ raw, rejection: "protocol" })),
  gen.constantFrom("http://user:pass@example.com/", "https://user@example.com/").map((raw) => ({ raw, rejection: "credentials" })),
  gen
    .tuple(gen.constantFrom("localhost", "LOCALHOST", "app.localhost", "printer.local", "svc.internal", "API.LOCAL."), gen.constantFrom("http", "https"), gen.constantFrom("", ":8080"))
    .map(([host, scheme, port]) => ({ raw: scheme + "://" + host + port + "/path", rejection: "local-host" })),
  gen
    .oneOf(
      gen.constantFrom("127.0.0.1", "10.1.2.3", "192.168.0.1", "169.254.1.1", "172.16.0.1", "172.31.255.255", "0.0.0.0", "100.64.0.1", "224.0.0.1"),
      gen.constantFrom("[::1]", "[fe80::1]", "[fc00::1]", "[::ffff:127.0.0.1]", "[2001:db8::1]"),
    )
    .map((host) => ({ raw: "http://" + host + ":9/x", rejection: "private-address" })),
  gen.constantFrom("1.1.1.1", "8.8.8.8", "93.184.216.34").map((host) => ({ raw: "https://" + host + ":443/a", rejection: "allowed" })),
);

propTest(
  "resolvePinnedTarget rejects non-http, credentialed, reserved hostnames, and private literals without DNS",
  property(resolvedUrlCase, async (item) => {
    if (item.rejection === "allowed") {
      const target = await resolvePinnedTarget(item.raw);
      expect(target.hostname).toBe(new URL(item.raw).hostname);
      expect(target.address).toBe(target.hostname);
      expect(target.family).toBe(4);
      return;
    }
    let caught: unknown;
    try {
      await resolvePinnedTarget(item.raw);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = String((caught as Error).message);
    if (item.rejection === "protocol") expect(message).toContain("only supports http and https");
    if (item.rejection === "credentials") expect(message).toContain("cannot contain credentials");
    if (item.rejection === "local-host") expect(message).toContain("blocked a local or private host");
    if (item.rejection === "private-address") expect(message).toContain("blocked a private address");
  }),
);

const fetchValidationCase = gen.oneOf(
  gen
    .oneOf(gen.constant(""), gen.constant("   "), gen.constant(42), gen.constant(null), gen.array(gen.constant("x"), { maxLength: 1 }))
    .map((rawUrl) => ({ rawUrl, init: undefined, typeError: true, contains: "non-empty string" })),
  gen.constantFrom("bad", 5, [], null).map((init) => ({ rawUrl: "http://127.0.0.1:9/", init, typeError: true, contains: "plain object" })),
  gen.constantFrom(5, null, {}, []).map((method) => ({ rawUrl: "http://127.0.0.1:9/", init: { method }, typeError: true, contains: "method must be a string" })),
  gen
    .constantFrom("POST", "put", "Delete", "PATCH", "OPTIONS", "TRACE", "CONNECT", "")
    .map((method) => ({ rawUrl: "http://127.0.0.1:9/", init: { method }, typeError: true, contains: "only supports GET and HEAD" })),
  gen.constantFrom("", "payload", 0, false, {}, [1]).map((body) => ({ rawUrl: "http://127.0.0.1:9/", init: { body }, typeError: true, contains: "request body" })),
  gen.constantFrom("sometimes", "manual ", 3, null, true).map((redirect) => ({ rawUrl: "http://127.0.0.1:9/", init: { redirect }, typeError: true, contains: "redirect" })),
  gen
    .constantFrom("host", "HOST", "Authorization", "proxy-authorization", "Cookie", "connection", "Content-Length", "transfer-encoding", "Upgrade", "TE")
    .map((header) => ({ rawUrl: "http://127.0.0.1:9/", init: { headers: { [header]: "v" } }, typeError: true, contains: "does not allow" })),
  gen
    .constantFrom("", "   ", "bad header", "bad:header", "caf\u00e9")
    .map((header) => ({ rawUrl: "http://127.0.0.1:9/", init: { headers: { [header]: "v" } }, typeError: true, contains: "header" })),
  gen
    .constantFrom(5, null, {}, [])
    .map((value) => ({ rawUrl: "http://127.0.0.1:9/", init: { headers: { "X-Test": value } }, typeError: true, contains: "must be a string" })),
  gen
    .constantFrom("a\r\nb", "a\nb", "a\rb")
    .map((value) => ({ rawUrl: "http://127.0.0.1:9/", init: { headers: { "X-Test": value } }, typeError: true, contains: "invalid character" })),
  gen.constantFrom("string", 5, null, []).map((headers) => ({ rawUrl: "http://127.0.0.1:9/", init: { headers }, typeError: true, contains: "plain object" })),
  gen
    .constantFrom("http://127.0.0.1:9/", "http://[::1]:9/", "http://10.0.0.1:9/", "https://192.168.1.1/")
    .map((rawUrl) => ({ rawUrl, init: {}, typeError: false, contains: "blocked a private address" })),
  gen
    .constantFrom("http://localhost:9/", "http://svc.local/", "https://box.internal/", "http://foo.localhost/")
    .map((rawUrl) => ({ rawUrl, init: {}, typeError: false, contains: "blocked a local or private host" })),
);

const FETCH_LIMITS = { maxFileBytes: 1024, maxOutputBytes: 1024, maxToolCalls: 4, timeoutMs: 5_000 };

async function withFetchServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  run: (url: string, limits: any, hits: () => number) => Promise<void>,
  limitOverrides: Record<string, number> = {},
): Promise<void> {
  let hitCount = 0;
  const server = http.createServer((req, res) => {
    hitCount += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP server address");
  const origLookup = dns.lookup;
  const origRequest = http.request;
  // SAFETY: pin DNS lookups to a public fixture address so webfetch SSRF checks allow the local server.
  dns.lookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as any;
  // SAFETY: redirect HTTP requests to the loopback fixture server.
  http.request = ((options: any, callback?: any) =>
    origRequest.call(http, { ...options, host: "127.0.0.1", port: address.port, family: 4 }, callback)) as any;
  try {
    await run(
      "http://example.test/page",
      { maxFileBytes: 1024, maxOutputBytes: 4096, maxToolCalls: 4, timeoutMs: 5_000, ...limitOverrides },
      () => hitCount,
    );
  } finally {
    dns.lookup = origLookup;
    http.request = origRequest;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function withWebfetchFixture(
  body: string | Buffer,
  contentType: string,
  run: (url: string, limits: any) => Promise<void>,
  limitOverrides: Record<string, number> = {},
): Promise<void> {
  return withFetchServer(
    (_req, res) => {
      res.writeHead(200, { "Content-Type": contentType });
      res.end(body);
    },
    (url, limits) => run(url, limits),
    limitOverrides,
  );
}

const withCountingFetchFixture = withFetchServer;

async function executeFetchRuntime(runtime: any, code: string): Promise<any> {
  const outcome = await runtime.execute(code);
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  return outcome.value;
}

function makeFetchRuntime(limits: any, extraGlobals: () => Record<string, any> = () => ({})) {
  return Runtime.make({
    limits: { timeoutMs: 5_000, maxOutputBytes: 4_096 }, typescript: true, translate: { functions: "drop", promises: "await", arrayBuffers: "preserve" },
    globals: () => ({ fetch: Host.fn(async ([rawUrl, init]: any[]) => fetchTool(rawUrl, init, limits), { type: "async" }), ...extraGlobals() }),
  });
}

propTest(
  "fetchTool rejects invalid methods, bodies, headers, redirects, and private targets before any network request",
  property(fetchValidationCase, async (item) => {
    let caught: unknown;
    try {
      await fetchTool(item.rawUrl as any, item.init as any, FETCH_LIMITS as any);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught instanceof TypeError).toBe(item.typeError);
    expect(String((caught as Error).message)).toContain(item.contains);
  }),
);

describe("code-mode-mcp pure helpers", () => {
  test("scrubJsonValue preserves sensitive JSON keys and scrubs secret string values", () => {
    expect(scrubJsonValue('{"password":"p@ssw0rd","token":"118","nested":{"secret":"value"},"ok":true}')).toEqual({
      password: "p@ssw0rd",
      token: "118",
      nested: { secret: "value" },
      ok: true,
    });
    expect(scrubJsonValue('{"password":"keep","note":"Bearer abcdefghijklmnop"}')).toEqual({
      password: "keep",
      note: "Bearer [REDACTED]",
    });
  });

  test("readLimitedResponseBody reports truncation for oversized fetch responses", async () => {
    const response = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from("hello ");
        yield Buffer.from("world");
      },
    };
    expect(await readLimitedResponseBody(response as any, 8)).toEqual({ body: "hello wo", truncated: true });
    const small = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from("hi");
      },
    };
    expect(await readLimitedResponseBody(small as any, 8)).toEqual({ body: "hi", truncated: false });
  });

  test("readLimitedResponseBytes keeps raw non-UTF-8 bytes and reports truncation at the byte cap", async () => {
    const response = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from([0x89, 0x50, 0x4e, 0x47]);
        yield Buffer.from([0x00, 0xff, 0x61]);
      },
    };
    const capped = await readLimitedResponseBytes(response as any, 6);
    expect(capped.truncated).toBe(true);
    expect([...capped.bytes]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const small = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from([0x89, 0x50]);
      },
    };
    const full = await readLimitedResponseBytes(small as any, 8);
    expect(full.truncated).toBe(false);
    expect([...full.bytes]).toEqual([0x89, 0x50]);
  });

  test("webfetch rejects binary MIME types and accepts textual MIME types", async () => {
    for (const [body, contentType, mime] of [
      ["%PDF-1.7 fake", "application/pdf", "application/pdf"],
      [Buffer.from([0x89, 0x50, 0x4e, 0x47]), "image/png", "image/png"],
      ["raw-bytes", "application/octet-stream; charset=binary", "application/octet-stream"],
    ] as const) {
      await withWebfetchFixture(body as any, contentType, async (url, limits) => {
        let caught: unknown;
        try {
          await webfetchTool({ url, format: "raw" }, limits);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        const message = String((caught as Error).message);
        expect(message).toContain(mime);
        expect(message).toContain("arrayBuffer()");
      });
    }
    await withWebfetchFixture('{"ok":true}', "application/json; charset=utf-8", async (url, limits) => {
      const result = await webfetchTool({ url, format: "json" }, limits);
      expect(result.json).toEqual({ ok: true });
    });
    await withWebfetchFixture('{"problem":"bad"}', "application/problem+json", async (url, limits) => {
      const result = await webfetchTool({ url, format: "json" }, limits);
      expect(result.json).toEqual({ problem: "bad" });
    });
    await withWebfetchFixture("<p>hello html</p>", "text/html; charset=utf-8", async (url, limits) => {
      const result = await webfetchTool({ url, format: "markdown" }, limits);
      expect(result.content).toContain("hello html");
    });
    await withWebfetchFixture("<root><a>1</a></root>", "application/xml", async (url, limits) => {
      const result = await webfetchTool({ url, format: "text" }, limits);
      expect(result.content).toContain("<a>1</a>");
    });
  });

  test("webfetch re-scrubs secrets revealed after HTML-to-markdown conversion", async () => {
    const secret = "sk-ant-api03-htmlconverted123456";
    const encoded = "&#115;" + secret.slice(1);
    expect(encoded).not.toContain(secret);
    await withWebfetchFixture(`<p>${encoded}</p>`, "text/html", async (url, limits) => {
      const result = await webfetchTool({ url, format: "markdown" }, limits);
      expect(result.status).toBe(200);
      expect(result.content).not.toContain(secret);
      expect(result.content).toContain("[REDACTED]");
    });
  });

  test("webfetch scrubs sensitive tokens across json, raw, markdown, and text formats in a single pass", async () => {
    const jsonToken = "sk-ant-api03-jsonfield123456";
    const jsonBearer = "jsonbearervalue123456";
    const jsonBody = JSON.stringify(
      {
        token: "keep-key",
        api_key: jsonToken,
        note: `Bearer ${jsonBearer}`,
      },
      null,
      2,
    );
    await withWebfetchFixture(jsonBody, "application/json; charset=utf-8", async (url, limits) => {
      const jsonResult = await webfetchTool({ url, format: "json" }, limits);
      expect(jsonResult.truncated).toBe(false);
      expect(jsonResult.json).toEqual({
        token: "keep-key",
        api_key: "[REDACTED]",
        note: "Bearer [REDACTED]",
      });
      const textResult = await webfetchTool({ url, format: "text" }, limits);
      expect(textResult.truncated).toBe(false);
      expect(textResult.content).toBe('{"token=[REDACTED],"api_key=[REDACTED],"note":"Bearer [REDACTED]"}');
      expect(textResult.content).not.toContain(jsonToken);
      expect(textResult.content).not.toContain(jsonBearer);
    });

    const rawToken = "sk-ant-api03-rawvalue123456";
    const rawBearer = "rawbearervalue123456";
    const rawBody = `line one\nAuthorization: Bearer ${rawBearer}\napi_key=${rawToken}\nline four`;
    await withWebfetchFixture(rawBody, "text/plain; charset=utf-8", async (url, limits) => {
      const result = await webfetchTool({ url, format: "raw" }, limits);
      expect(result.truncated).toBe(false);
      expect(result.content).not.toContain(rawToken);
      expect(result.content).not.toContain(rawBearer);
      expect(result.content).toBe("line one\nAuthorization: [REDACTED]\napi_key=[REDACTED]\nline four");
    });

    const htmlToken = "sk-ant-api03-htmlbody123456";
    const htmlLinkToken = "htmllinktoken123456";
    const htmlEncoded = "&#115;" + htmlToken.slice(1);
    const htmlBody = `<p>key ${htmlEncoded} and <a href="https://example.com/cb?token=${htmlLinkToken}">docs</a></p>`;
    await withWebfetchFixture(htmlBody, "text/html; charset=utf-8", async (url, limits) => {
      const mdResult = await webfetchTool({ url, format: "markdown" }, limits);
      expect(mdResult.truncated).toBe(false);
      expect(mdResult.content).not.toContain(htmlToken);
      expect(mdResult.content).not.toContain(htmlLinkToken);
      expect(mdResult.content).toContain("[REDACTED]");
      expect(mdResult.content).toContain("[docs](https://example.com/cb?token=[REDACTED]");

      const textResult = await webfetchTool({ url, format: "text" }, limits);
      expect(textResult.truncated).toBe(false);
      expect(textResult.content).not.toContain(htmlToken);
      expect(textResult.content).not.toContain(htmlLinkToken);
      expect(textResult.content).toContain("key [REDACTED] and docs");
    });
  });

  test("webfetch truncates a single oversized response chunk to its byte-limit prefix", async () => {
    const body = "a".repeat(256);
    await withWebfetchFixture(
      body,
      "text/plain",
      async (url, limits) => {
        const result = await webfetchTool({ url, format: "raw" }, limits);
        expect(result.truncated).toBe(true);
        expect(result.content).toBe("a".repeat(64));
      },
      { maxFileBytes: 64 },
    );
  });

  test("explicit challenge cases", () => {
    const md = htmlToMarkdown(
      '<head><title>hidden</title></head><p><a href="javascript:alert(1)">bad</a> <a href="data:text/html,x">data</a> &amp; &#65;</p><table><tr><th>K</th></tr><tr><td>a|b</td></tr></table>',
      "https://example.com/",
    );
    expect(md).not.toContain("hidden");
    expect(md).not.toContain("javascript:");
    expect(md).not.toContain("data:");
    expect(md).toContain("bad data & A");
    expect(md).toContain("| K |\n| --- |\n| a\\|b |");
  });

  test("fetch().arrayBuffer() returns a real ArrayBuffer copy of the buffered bytes through psychoscript", async () => {
    await withWebfetchFixture("hello", "text/plain", async (url, limits) => {
      const runtime = makeFetchRuntime(limits);
      const code = `const r = await fetch(${JSON.stringify(url)}); const b = await r.arrayBuffer(); const t = await r.text(); return { isArrayBuffer: b instanceof ArrayBuffer, byteLength: b.byteLength, bytes: Array.from(new Uint8Array(b)), text: t };`;
      expect(await executeFetchRuntime(runtime, code)).toEqual({ isArrayBuffer: true, byteLength: 5, bytes: [104, 101, 108, 108, 111], text: "hello" });
    });
  });

  test("fetch().arrayBuffer() is byte-exact for non-UTF-8 payloads while text() stays scrubbed", async () => {
    const secret = "Bearer abcdefghijklmnop";
    const payload = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]), Buffer.from(" " + secret, "utf8")]);
    await withWebfetchFixture(payload, "application/octet-stream", async (url, limits) => {
      const runtime = makeFetchRuntime(limits);
      const code = `const r = await fetch(${JSON.stringify(url)}); const b = await r.arrayBuffer(); const t = await r.text(); return { isArrayBuffer: b instanceof ArrayBuffer, bytes: Array.from(new Uint8Array(b)), textHasReplacement: t.includes("\\uFFFD"), textHasSecret: t.includes("abcdefghijklmnop"), textHasRedacted: t.includes("[REDACTED]") };`;
      expect(await executeFetchRuntime(runtime, code)).toEqual({
        isArrayBuffer: true,
        bytes: [...payload],
        textHasReplacement: true,
        textHasSecret: false,
        textHasRedacted: true,
      });
    });
  });

  test("webfetch truncates multi-byte UTF-8 at maxOutputBytes without emitting U+FFFD", async () => {
    const body = "€".repeat(20) + "😀".repeat(20);
    await withWebfetchFixture(body, "text/plain; charset=utf-8", async (url, limits) => {
      for (const maxOutputBytes of [1, 2, 3, 4, 5, 61, 62, 63, 64]) {
        const result = await webfetchTool({ url, format: "raw" }, { ...limits, maxOutputBytes });
        expect(result.truncated).toBe(true);
        expect(result.content).not.toContain("\uFFFD");
        expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(maxOutputBytes);
      }
    });
  });

  test("fetchTool decodes and scrubs lazily across arrayBuffer(), text(), json(), and HEAD", async () => {
    const jsonPayload = JSON.stringify({ token: "keep-key", api_key: "sk-ant-api03-lazyjson123456", note: "Bearer lazybearer123456" });
    await withWebfetchFixture(jsonPayload, "application/json", async (url, limits) => {
      const runtime = makeFetchRuntime(limits);
      const code = `const r = await fetch(${JSON.stringify(url)}, { method: "GET" }); const b = await r.arrayBuffer(); const parsed = await r.json(); const t1 = await r.text(); const t2 = await r.text(); return { status: r.status, ok: r.ok, byteLength: b.byteLength, bytes: Array.from(new Uint8Array(b)), parsed, sameText: t1 === t2, hasKey: t1.includes("sk-ant-api03-lazyjson123456"), hasBearer: t1.includes("lazybearer123456"), hasRedacted: t1.includes("[REDACTED]") };`;
      expect(await executeFetchRuntime(runtime, code)).toEqual({
        status: 200,
        ok: true,
        byteLength: Buffer.byteLength(jsonPayload, "utf8"),
        bytes: [...Buffer.from(jsonPayload, "utf8")],
        parsed: {
          token: "keep-key",
          api_key: "[REDACTED]",
          note: "Bearer [REDACTED]",
        },
        sameText: true,
        hasKey: false,
        hasBearer: false,
        hasRedacted: true,
      });
    });

    await withWebfetchFixture("unused", "text/plain", async (url, limits) => {
      const runtime = makeFetchRuntime(limits);
      const code = `const r = await fetch(${JSON.stringify(url)}, { method: "HEAD" }); return { status: r.status, text: await r.text(), byteLength: (await r.arrayBuffer()).byteLength };`;
      expect(await executeFetchRuntime(runtime, code)).toEqual({ status: 200, text: "", byteLength: 0 });
    });
  });

  test("fetchTool rejects invalid AbortSignal values and pre-aborted signals before any network request", async () => {
    await withFetchServer(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("hello");
      },
      async (url, limits, hits) => {
        for (const signal of [123, {}, "abort", true] as any[]) {
          let caught: unknown;
          try {
            await fetchTool(url, { signal }, limits);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(TypeError);
          expect(String((caught as Error).message)).toBe("fetch signal must be an AbortSignal");
        }
        expect(hits()).toBe(0);

        let preAborted: unknown;
        try {
          await fetchTool(url, { signal: AbortSignal.abort() }, limits);
        } catch (err) {
          preAborted = err;
        }
        expect((preAborted as any).name).toBe("AbortError");
        expect(hits()).toBe(0);

        const nullSignal = await fetchTool(url, { signal: null }, limits);
        expect(nullSignal.status).toBe(200);
        expect(nullSignal.ok).toBe(true);
        expect(hits()).toBe(1);
      },
    );

    await withWebfetchFixture("hello", "text/plain", async (url, limits) => {
      const result = await fetchTool(url, { signal: null }, limits);
      expect(result.status).toBe(200);
      expect(result.ok).toBe(true);
    });
  });

  test("psychoscript Runtime rejects invalid AbortSignal values and pre-aborted signals with zero hits", async () => {
    await withFetchServer(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("hello");
      },
      async (url, limits, hits) => {
        const makeRuntime = () => makeFetchRuntime(limits);

        for (const literal of ["123", "{}", '"abort"', "true"]) {
          const outcome = await makeRuntime().execute(`await fetch(${JSON.stringify(url)}, { signal: ${literal} }); return 1;`);
          expect(outcome.ok).toBe(false);
          if (!outcome.ok) expect(String((outcome.error as any).message)).toContain("fetch signal must be an AbortSignal");
        }
        expect(hits()).toBe(0);

        const preAborted = await makeRuntime().execute(`await fetch(${JSON.stringify(url)}, { signal: AbortSignal.abort() }); return 1;`);
        expect(preAborted.ok).toBe(false);
        if (!preAborted.ok) expect(String((preAborted.error as any).message)).toContain("AbortError");
        expect(hits()).toBe(0);
      },
    );
  });

  test("psychoscript Runtime aborts an in-flight fetch when AbortController aborts a held response", async () => {
    await withFetchServer(
      () => {
        // Held response: never write or end; the abort must tear the request down.
      },
      async (url, limits, hits) => {
        const runtime = makeFetchRuntime(limits, () => ({
          waitHit: Host.fn(
            async () => {
              for (let i = 0; i < 200; i += 1) {
                if (hits() >= 1) return 1;
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
              return 0;
            },
            { type: "async" },
          ),
        }));
        const code = `const c = new AbortController(); const p = fetch(${JSON.stringify(url)}, { signal: c.signal }); const h = await waitHit(); c.abort(); try { await p; return { ok: true, h }; } catch (e) { return { aborted: true, h, name: e && e.name, message: String(e && e.message || e) }; }`;
        const value = await executeFetchRuntime(runtime, code);
        expect(value.aborted).toBe(true);
        expect(value.h).toBe(1);
        expect(["AbortError", "Error"]).toContain(value.name);
        expect(String(value.message)).toContain("aborted");
        expect(hits()).toBe(1);
      },
    );
  });

  test("executeCodeModeScript exposes abort globals and maps signal validation and aborts", async () => {
    await withWorkspaceFixture(async (root) => {
      const runExec = (code: string) => runCodeModeScript(root, code);
      const globals = await runExec(
        "const c = new AbortController(); return { ac: typeof AbortController, as: typeof AbortSignal, de: typeof DOMException, inst: c.signal instanceof AbortSignal };",
      );
      expect(globals.output.result).toEqual({ ac: "function", as: "function", de: "function", inst: true });

      await withFetchServer(
        (_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("hello");
        },
        async (url, _limits, hits) => {
          const invalid = await runExec(`await fetch(${JSON.stringify(url)}, { signal: 123 }); return 1;`).then(
            () => null,
            (err: unknown) => err,
          );
          expect(invalid).toBeInstanceOf(DiagnosticError);
          expect(diagnosticOf(invalid).kind).toBe("InvalidToolInput");
          expect(String(diagnosticOf(invalid).message)).toContain("fetch signal must be an AbortSignal");
          expect(hits()).toBe(0);

          const preAborted = await runExec(`await fetch(${JSON.stringify(url)}, { signal: AbortSignal.abort() }); return 1;`).then(
            () => null,
            (err: unknown) => err,
          );
          expect(preAborted).toBeInstanceOf(DiagnosticError);
          expect(diagnosticOf(preAborted).kind).toBe("ToolFailure");
          expect(String(diagnosticOf(preAborted).message)).toContain("operation was aborted");
          expect(hits()).toBe(0);

          const nullSignal = await runExec(`const r = await fetch(${JSON.stringify(url)}, { signal: null }); return { status: r.status, text: await r.text() };`);
          expect(nullSignal.output.result).toEqual({ status: 200, text: "hello" });
          expect(hits()).toBe(1);
        },
      );
    });
  });
});

const WORKER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "code-mode-mcp.mjs");
const WORKER_MAX_OUTPUT_BYTES = 1024;
const WORKER_MAX_INPUT_BYTES = 4 * 1024 * 1024;
const WORKER_OVER_LIMIT_EXTRA = 65_536;
const WORKER_MESSAGE_TIMEOUT_MS = 4_000;
const WORKER_TEST_TIMEOUT_MS = 15_000;
const WORKER_64K_ENV: Record<string, string> = {
  OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536",
  OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "4096",
};

const READ_GLOB_GREP_CODE = [
  "const out = {};",
  'out.read = await tools.read({ path: "notes.txt", offset: 1, limit: 3, lineNumbers: true });',
  'out.glob = await tools.glob({ pattern: "*.txt" });',
  'out.grep = await tools.grep({ pattern: "needle", contextLines: 1, maxMatchesPerFile: 1 });',
  'out.multi = await tools.grep({ pattern: "foo\\\\s+bar", multiline: true, contextLines: 1, maxMatchesPerFile: 1 });',
  "out.envErr = null;",
  'try { await tools.read({ path: ".env" }); } catch (e) { out.envErr = String(e && e.message || e); }',
  "return out;",
].join("\n");

interface WorkerMessage {
  readonly [key: string]: any;
}

interface WorkerExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
}

interface WorkerHandle {
  readonly child: ChildProcessWithoutNullStreams;
  readonly messages: WorkerMessage[];
  readonly rawStdout: string;
  next(predicate: (message: WorkerMessage) => boolean, timeoutMs?: number): Promise<WorkerMessage>;
  send(message: unknown): void;
  sendRaw(payload: string): Promise<void>;
  readonly exited: Promise<WorkerExit>;
}

function createWorkspaceFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "code-mode-worker-test-"));
  try {
    fs.writeFileSync(path.join(root, "notes.txt"), "alpha\nneedle one\nbeta\nneedle two\ngamma\n", "utf8");
    fs.writeFileSync(path.join(root, "multi.txt"), "begin\nfoo\nbar\nend\n", "utf8");
    fs.writeFileSync(path.join(root, "binary.dat"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0, 1, 2]));
    fs.writeFileSync(path.join(root, "image.png"), "needle");
    fs.writeFileSync(path.join(root, "large.txt"), "needle " + "x".repeat(1500), "utf8");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=needle\n", "utf8");
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return root;
}

async function withWorkspaceFixture<T>(fn: (root: string) => T | Promise<T>): Promise<T> {
  const root = createWorkspaceFixture();
  try {
    return await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function writeWorkspaceFile(root: string, rel: string, content: string): void {
  const target = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

function trySymlink(target: string, linkPath: string, type?: "junction" | "file"): boolean {
  try {
    if (type) fs.symlinkSync(target, linkPath, type);
    else fs.symlinkSync(target, linkPath);
    return true;
  } catch {
    return false;
  }
}

function removeLink(linkPath: string): void {
  try {
    fs.unlinkSync(linkPath);
  } catch {
    try {
      fs.rmdirSync(linkPath);
    } catch {}
  }
}

function runCodeModeScript(root: string, code: string, onPrepared?: () => void): Promise<any> {
  return executeCodeModeScript(
    { workspaceRoot: root, timeoutMs: 5_000, maxOutputBytes: 1024 * 1024, maxFileBytes: 1024 * 1024, maxToolCalls: 1_000, code, mcpServerNames: [], onPrepared },
    { search: async () => [], call: async () => ({}) },
    undefined,
  );
}

interface DiagnosticInfo {
  readonly kind?: string;
  readonly message?: string;
  readonly suggestions?: string[];
}

function diagnosticOf(error: unknown): DiagnosticInfo {
  return (error as { readonly diagnostic: DiagnosticInfo }).diagnostic;
}

function startWorker(root: string, envOverrides: Record<string, string> = {}, binary: string = process.execPath, messageTimeoutMs: number = WORKER_MESSAGE_TIMEOUT_MS): WorkerHandle {
  const child = spawn(binary, [WORKER_PATH], {
    env: {
      ...process.env,
      OPENCODE_AGY_CLIENT_WORKSPACE_ROOT: root,
      OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: String(WORKER_MAX_OUTPUT_BYTES),
      OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "1024",
      OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS: "5000",
      ...envOverrides,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
  const messages: WorkerMessage[] = [];
  let rawStdout = "";
  child.stdout.on("data", (chunk: Buffer | string) => { rawStdout += typeof chunk === "string" ? chunk : chunk.toString("utf8"); });
  const queued: WorkerMessage[] = [];
  const waiters: Array<{ predicate: (message: WorkerMessage) => boolean; resolve: (message: WorkerMessage) => void }> = [];
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let message: WorkerMessage;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    messages.push(message);
    const index = waiters.findIndex((waiter) => waiter.predicate(message));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      waiter!.resolve(message);
    } else {
      queued.push(message);
    }
  });
  child.stderr.on("data", () => {});
  child.stdin.on("error", () => {});

  const exited = new Promise<WorkerExit>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null, signal: string | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, signal, timedOut });
    };
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      finish(null, null, true);
    }, messageTimeoutMs);
    child.on("exit", (code, signal) => finish(code, signal, false));
    child.on("error", () => finish(null, null, false));
  });

  function next(predicate: (message: WorkerMessage) => boolean, timeoutMs = messageTimeoutMs): Promise<WorkerMessage> {
    const index = queued.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]!);
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = {
        predicate,
        resolve: (message: WorkerMessage) => {
          if (timer) clearTimeout(timer);
          resolve(message);
        },
      };
      timer = setTimeout(() => {
        const waiterIndex = waiters.indexOf(waiter);
        if (waiterIndex >= 0) waiters.splice(waiterIndex, 1);
        reject(new Error("worker message timeout"));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  return {
    child,
    messages,
    get rawStdout() {
      return rawStdout;
    },
    next,
    send(message) {
      child.stdin.write(JSON.stringify(message) + "\n", "utf8");
    },
    sendRaw(payload) {
      return new Promise((resolve) => {
        child.stdin.write(payload + "\n", "utf8", () => resolve());
      });
    },
    exited,
  };
}

async function withWorkerFixture(run: (worker: WorkerHandle, root: string) => Promise<void>, envOverrides: Record<string, string> = {}, binary: string = process.execPath, messageTimeoutMs: number = WORKER_MESSAGE_TIMEOUT_MS): Promise<void> {
  const root = createWorkspaceFixture();
  let worker: WorkerHandle | undefined;
  try {
    worker = startWorker(root, envOverrides, binary, messageTimeoutMs);
    await run(worker, root);
  } finally {
    try {
      worker?.child.kill("SIGKILL");
    } catch {}
    await worker?.exited;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function nextMessage(worker: WorkerHandle, type: string): Promise<WorkerMessage> {
  const message = await worker.next((pending) => pending.type === type);
  expect(message.type).toBe(type);
  return message;
}

function expectExit(exit: WorkerExit, code: number): void {
  expect(exit.timedOut).toBe(false);
  expect(exit.code).toBe(code);
  expect(exit.signal).toBeNull();
}

function expectCleanExit(exit: WorkerExit): void {
  expectExit(exit, 0);
}

interface WorkerRunContext {
  readonly worker: WorkerHandle;
  readonly root: string;
  readonly done: WorkerMessage;
}

interface WorkerRunOptions {
  readonly env?: Record<string, string>;
  readonly binary?: string;
  readonly messageTimeoutMs?: number;
  readonly extra?: Record<string, unknown>;
  readonly prepare?: (root: string) => void;
  readonly ok?: boolean;
}

async function withWorkerRun(
  code: string,
  check: (ctx: WorkerRunContext) => void | Promise<void>,
  options: WorkerRunOptions = {},
): Promise<void> {
  await withWorkerFixture(async (worker, root) => {
    options.prepare?.(root);
    worker.send({ type: "run", code, ...options.extra });
    const done = await nextMessage(worker, "done");
    expectCleanExit(await worker.exited);
    expect(done.ok).toBe(options.ok ?? true);
    await check({ worker, root, done });
  }, options.env, options.binary, options.messageTimeoutMs);
}

function workerTest(name: string, code: string, check: (ctx: WorkerRunContext) => void | Promise<void>, options: WorkerRunOptions = {}): void {
  test(name, () => withWorkerRun(code, check, options), WORKER_TEST_TIMEOUT_MS);
}

describe("executeCodeModeScript prepared signal", () => {
  const runDirect = (code: string, onPrepared: () => void): Promise<any> =>
    withWorkspaceFixture((root) => runCodeModeScript(root, code, onPrepared));

  test("invokes onPrepared for valid JavaScript and TypeScript syntax", async () => {
    let jsPrepared = 0;
    const js = await runDirect("return { ok: true };", () => { jsPrepared += 1; });
    expect(jsPrepared).toBe(1);
    expect(js.output.result).toEqual({ ok: true });
    let tsPrepared = 0;
    const ts = await runDirect("const value: number = 7; return { value };", () => { tsPrepared += 1; });
    expect(tsPrepared).toBe(1);
    expect(ts.output.result).toEqual({ value: 7 });
  });

  test("throws DiagnosticError without invoking onPrepared on syntax error and empty code", async () => {
    let syntaxPrepared = 0;
    const syntaxErr = await runDirect("const broken = (", () => { syntaxPrepared += 1; }).catch((e: unknown) => e);
    expect(syntaxErr).toBeInstanceOf(DiagnosticError);
    expect(diagnosticOf(syntaxErr).kind).toBe("ParseError");
    expect(syntaxPrepared).toBe(0);
    let emptyPrepared = 0;
    const emptyErr = await runDirect("   \n\t", () => { emptyPrepared += 1; }).catch((e: unknown) => e);
    expect(emptyErr).toBeInstanceOf(DiagnosticError);
    expect(diagnosticOf(emptyErr).kind).toBe("ParseError");
    expect(emptyPrepared).toBe(0);
  });
});

describe("warm worker subprocess", () => {
  workerTest("executes cleanly after startup warmup and exits one-shot", "const x: number = 6; return { value: x * 7 };", ({ done }) => {
    expect(done.output.result).toEqual({ value: 42 });
  });

  test("keepAlive keeps the worker alive for sequential runs and stdin close exits cleanly; omitting keepAlive exits after one run", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({ type: "run", code: "return 1;", keepAlive: true });
      const first = await nextMessage(worker, "done");
      expect(first.ok).toBe(true);
      expect(first.reusable).toBe(true);
      expect(first.output.result).toBe(1);
      expect(worker.child.exitCode).toBeNull();
      expect(worker.child.signalCode).toBeNull();

      worker.send({ type: "run", code: "let secondRunLocal = 2; return secondRunLocal;", keepAlive: true });
      const second = await nextMessage(worker, "done");
      expect(second.ok).toBe(true);
      expect(second.reusable).toBe(true);
      expect(second.output.result).toBe(2);
      expect(worker.child.exitCode).toBeNull();

      worker.child.stdin.end();
      expectCleanExit(await worker.exited);
    }, {}, process.execPath, WORKER_TEST_TIMEOUT_MS);

    await withWorkerRun("return 3;", ({ done }) => {
      expect(done.reusable).toBe(false);
      expect(done.output.result).toBe(3);
    }, { binary: process.execPath, messageTimeoutMs: WORKER_TEST_TIMEOUT_MS });
  });

  test(
    "emits zero stdout before receiving run and still executes search and read cleanly",
    async () => {
      await withWorkerFixture(
        async (worker) => {
          await new Promise((resolve) => setTimeout(resolve, 1_200));
          expect(worker.rawStdout).toBe("");
          worker.send({
            type: "run",
            code: "const found = await search({ query: 'w' }); const file = await tools.read({ path: 'notes.txt', offset: 1, limit: 2, lineNumbers: true }); return { found, content: file.content };",
          });
          const searchCall = await nextMessage(worker, "mcp_search");
          expect(searchCall.query).toBe("w");
          worker.send({ type: "mcp_response", id: searchCall.id, ok: true, value: [{ server: "demo", tool: "ping_read" }] });
          const done = await nextMessage(worker, "done");
          expectCleanExit(await worker.exited);
          expect(done.ok).toBe(true);
          expect(done.output.result).toEqual({
            found: [{ server: "demo", tool: "ping_read" }],
            content: "1: alpha\n2: needle one",
          });
        },
        {},
        process.execPath,
        15_000,
      );
    },
    WORKER_TEST_TIMEOUT_MS,
  );
});

describe("erasable TypeScript annotations in execute scripts", () => {
  const runScript = (code: string): Promise<any> => withWorkspaceFixture((root) => runCodeModeScript(root, code));

  test("executes typed variables, function types, assertions, interfaces, and type aliases", async () => {
    const result = await runScript([
      "interface Point { x: number; y: number }",
      "type Pair = { total: number };",
      "const origin: Point = { x: 1, y: 2 };",
      "function sum(p: Point): number { return p.x + p.y; }",
      "const viaAssertion = sum(origin) as number;",
      "const pair: Pair = { total: viaAssertion };",
      "return pair.total + (origin.x as number);",
    ].join("\n"));
    expect(result.output.result).toBe(4);
  });

  test("plain JavaScript produces the same result as the typed equivalent", async () => {
    const typed = await runScript("const value: number = 20; function double(n: number): number { return n * 2; } return double(value);");
    const plain = await runScript("const value = 20; function double(n) { return n * 2; } return double(value);");
    expect(typed.output.result).toBe(40);
    expect(plain.output.result).toBe(typed.output.result);
  });

  test("reports a DiagnosticError ParseError for invalid typed syntax", async () => {
    const err = await runScript("const value: = 1; return value;").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DiagnosticError);
    expect(diagnosticOf(err).kind).toBe("ParseError");
    expect(String(diagnosticOf(err).message)).toContain("value");
  });
});

describe("glob sortBy none early-stop and sandbox diagnostics", () => {
  const runScript = (root: string, code: string): Promise<any> => runCodeModeScript(root, code);

  test("sortBy none stops after limit+1 matches, returns exact limit with truncated true, and invalid sortBy names all three modes", () =>
    withWorkspaceFixture(async (root) => {
      for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(root, `extra-${i}.txt`), "x", "utf8");
      const limited = await runScript(root, 'return await tools.glob({ pattern: "*.txt", sortBy: "none", limit: 2 });');
      expect(limited.output.result.files).toHaveLength(2);
      expect(limited.output.result.truncated).toBe(true);
      expect(new Set(limited.output.result.files).size).toBe(2);

      const all = await runScript(root, 'return await tools.glob({ pattern: "*.txt", sortBy: "none", limit: 100 });');
      expect(all.output.result.files).toHaveLength(8);
      expect(all.output.result.truncated).toBe(false);
      expect(new Set(all.output.result.files)).toEqual(new Set(["notes.txt", "multi.txt", "large.txt", "extra-0.txt", "extra-1.txt", "extra-2.txt", "extra-3.txt", "extra-4.txt"]));

      const invalid = await runScript(root, 'return await tools.glob({ pattern: "*.txt", sortBy: "bogus" });').catch((e: unknown) => e);
      expect(invalid).toBeInstanceOf(DiagnosticError);
      expect(String(diagnosticOf(invalid).message)).toContain("sortBy must be 'path', 'mtime', or 'none'");
    }));

  test("timer, eval, and Node-global references attach concrete sandbox suggestions", () =>
    withWorkspaceFixture(async (root) => {
      const cases: Array<{ readonly code: string; readonly suggestion: string }> = [
        { code: "setTimeout(() => {}, 1); return 1;", suggestion: "No timers (setTimeout/setInterval) exist in Code Mode; use tool wait_for/timeout options or return immediately." },
        { code: 'return eval("1 + 1");', suggestion: "Dynamic eval/Function is unavailable in Code Mode; run static JS directly." },
        { code: 'return require("node:fs");', suggestion: "Node globals (require/process/Buffer) are unavailable in Code Mode; use tools.* and standard JS." },
      ];
      for (const { code, suggestion } of cases) {
        const err = await runScript(root, code).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(DiagnosticError);
        expect(diagnosticOf(err).suggestions).toContain(suggestion);
      }
    }));
});

describe("code-mode-mcp worker subprocess", () => {
  test("prepared message precedes done for valid code and is absent on syntax error", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({ type: "run", code: "return { ok: true };" });
      const prepared = await nextMessage(worker, "prepared");
      const done = await nextMessage(worker, "done");
      expect(prepared.type).toBe("prepared");
      expect(worker.messages.findIndex((m) => m.type === "prepared")).toBeLessThan(worker.messages.findIndex((m) => m.type === "done"));
      expectCleanExit(await worker.exited);
    });
    await withWorkerFixture(async (worker) => {
      worker.send({ type: "run", code: "const broken = (" });
      const done = await nextMessage(worker, "done");
      expect(done.ok).toBe(false);
      expect(done.diagnostic.kind).toBe("ParseError");
      expect(worker.messages.some((m) => m.type === "prepared")).toBe(false);
      expectCleanExit(await worker.exited);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  workerTest(
    "read, glob, grep, multiline context, limits, skipped files, and sensitive path denial",
    READ_GLOB_GREP_CODE,
    ({ worker, done }) => {
      const result = done.output.result;
      expect(result.read.path).toBe("notes.txt");
      expect(result.read.content).toBe("1: alpha\n2: needle one\n3: beta");
      expect(result.read.totalLines).toBe(6);
      expect(result.read.truncated).toBe(true);
      expect(result.glob.files).toEqual(["large.txt", "multi.txt", "notes.txt"]);
      expect(result.grep.matches.length).toBe(1);
      expect(result.grep.matches[0].path).toBe("notes.txt");
      expect(result.grep.matches[0].line).toBe(2);
      expect(result.grep.matches[0].text).toBe("needle one");
      expect(result.grep.matches[0].before).toEqual(["alpha"]);
      expect(result.grep.matches[0].after).toEqual(["beta"]);
      expect(result.grep.skippedFiles).toBe(3);
      expect(result.multi.matches.length).toBe(1);
      expect(result.multi.matches[0].path).toBe("multi.txt");
      expect(result.multi.matches[0].line).toBe(2);
      expect(result.multi.matches[0].text).toBe("foo\nbar");
      expect(result.multi.matches[0].before).toEqual(["begin"]);
      expect(result.multi.matches[0].after).toEqual(["end"]);
      expect(typeof result.envErr).toBe("string");
      expect(result.envErr).toContain("sensitive file");
      expect(result.envErr).toContain(".env");
      expect(
        worker.messages.some(
          (message) => message.type === "tool_event" && message.tool === "read" && message.status === "error",
        ),
      ).toBe(true);
    },
  );

  test("host-proxied MCP success returns the result and call summary", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({ type: "run", mcpServerNames: ["mcp"], code: "return await tools.mcp.echo({ value: 7 });" });
      const call = await nextMessage(worker, "mcp_call");
      worker.send({ type: "mcp_response", id: call.id, ok: true, value: { echoed: 7 } });
      const done = await nextMessage(worker, "done");
      expect(done.output.result.echoed).toBe(7);
      expect(Array.isArray(done.toolCalls)).toBe(true);
      expect(done.toolCalls.length).toBe(1);
      expect(done.toolCalls[0].tool).toBe("mcp.echo");
      expect(done.toolCalls[0].status).toBe("completed");
      const calls = worker.messages.filter((message) => message.type === "mcp_call");
      expect(calls.length).toBe(1);
      expect(calls[0].server).toBe("mcp");
      expect(calls[0].tool).toBe("echo");
      expect(calls[0].args.value).toBe(7);
      expectCleanExit(await worker.exited);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  test("host-proxied MCP error surfaces the failure message", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({ type: "run", mcpServerNames: ["mcp"], code: "return await tools.mcp.echo({ value: 7 });" });
      const call = await nextMessage(worker, "mcp_call");
      worker.send({ type: "mcp_response", id: call.id, ok: false, kind: "ToolFailure", error: "host exploded" });
      const done = await nextMessage(worker, "done");
      expect(done.ok).toBe(false);
      expect(typeof done.error).toBe("string");
      expect(done.error).toContain("host exploded");
      const calls = worker.messages.filter((message) => message.type === "mcp_call");
      expect(calls.length).toBe(1);
      expect(calls[0].server).toBe("mcp");
      expect(calls[0].tool).toBe("echo");
      expect(calls[0].args.value).toBe(7);
      expectCleanExit(await worker.exited);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  test("host-proxied out-of-order MCP responses preserve Promise.all order", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({
        type: "run",
        mcpServerNames: ["mcp"],
        code: "return await Promise.all([tools.mcp.echo({ n: 1 }), tools.mcp.echo({ n: 2 })]);",
      });
      const first = await nextMessage(worker, "mcp_call");
      const second = await nextMessage(worker, "mcp_call");
      const calls = [first, second].sort((a, b) => Number(a.args?.n) - Number(b.args?.n));
      const replies: { n?: number; id?: number }[] = [];
      for (const call of [...calls].reverse()) {
        replies.push({ n: call.args?.n, id: call.id });
        worker.send({ type: "mcp_response", id: call.id, ok: true, value: { n: call.args?.n } });
      }
      const done = await nextMessage(worker, "done");
      expect(replies.length).toBe(2);
      expect(replies[0]!.n).toBe(2);
      expect(replies[1]!.n).toBe(1);
      expect(done.output.result).toEqual([{ n: 1 }, { n: 2 }]);
      const emittedCalls = worker.messages.filter((message) => message.type === "mcp_call");
      expect(emittedCalls.length).toBe(2);
      expect(emittedCalls.every((call) => call.server === "mcp" && call.tool === "echo")).toBe(true);
      expectCleanExit(await worker.exited);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  test("tool namespace uses own-property lookups and keeps Object prototype names as MCP servers", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({
        type: "run",
        mcpServerNames: ["toString"],
        code: 'let ctor; try { await tools.constructor({}); ctor = "resolved"; } catch (e) { ctor = String(e && e.message || e); } return { echo: await tools.toString.echo({ value: 3 }), ctor };',
      });
      const call = await nextMessage(worker, "mcp_call");
      worker.send({ type: "mcp_response", id: call.id, ok: true, value: { echoed: call.args.value } });
      const done = await nextMessage(worker, "done");
      expect(done.output.result.echo).toEqual({ echoed: 3 });
      expect(typeof done.output.result.ctor).toBe("string");
      expect(done.output.result.ctor).toContain("tools.constructor");
      expect(call.server).toBe("toString");
      expect(call.tool).toBe("echo");
      expect(call.args.value).toBe(3);
      expectCleanExit(await worker.exited);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  test("duplicate run message is ignored by the single-run gate", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({ type: "run", mcpServerNames: ["mcp"], code: "return await tools.mcp.echo({ first: true });" });
      const call = await nextMessage(worker, "mcp_call");
      worker.send({ type: "run", mcpServerNames: ["mcp"], code: "return 'SECOND';" });
      worker.send({ type: "mcp_response", id: call.id, ok: true, value: { first: true } });
      const done = await nextMessage(worker, "done");
      const doneMessages = worker.messages.filter((message) => message.type === "done");
      expect(doneMessages.length).toBe(1);
      expect(done.output?.result?.first).toBe(true);
      expect(done.output.result).not.toBe("SECOND");
      expectCleanExit(await worker.exited);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  workerTest("maxOutputBytes rejects oversized execution output", "return 'x'.repeat(2048);", ({ done }) => {
    expect(done.diagnostic.kind).toBe("Truncated");
    expect(String(done.error ?? "")).toContain("output limit");
  }, { ok: false });

  workerTest(
    "intermediate tool results above maxOutputBytes but within maxFileBytes succeed when filtered to compact final output",
    'const r = await tools.read({ path: "large.txt" }); return { length: r.content.length, truncated: r.truncated };',
    ({ done }) => {
      expect(done.output.result).toEqual({ length: 1507, truncated: false });
    },
    {
      env: {
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "1024",
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "4096",
      },
    },
  );

  workerTest(
    "default unlimited tool calls allow more than 256 calls while tool events stay capped at 256",
    'let count = 0; for (let i = 0; i < 300; i += 1) { const r = await tools.glob({ pattern: "notes.txt" }); count += r.files.length; } return { count };',
    ({ worker, done }) => {
      expect(done.output.result).toEqual({ count: 300 });
      expect(done.toolCalls.length).toBe(64);
      const toolEvents = worker.messages.filter((message) => message.type === "tool_event");
      expect(toolEvents.length).toBe(256);
    },
  );

  test("search allows more than 64 calls with the default unlimited worker settings", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({
        type: "run",
        code: 'let count = 0; for (let i = 0; i < 70; i += 1) { const r = await search({ query: "q" + i }); count += r.hits; } return { count };',
      });
      for (let i = 0; i < 70; i += 1) {
        const searchMessage = await nextMessage(worker, "mcp_search");
        worker.send({ type: "mcp_response", id: searchMessage.id, ok: true, value: { hits: 1 } });
      }
      const done = await nextMessage(worker, "done");
      expect(done.output.result).toEqual({ count: 70 });
      const searchMessages = worker.messages.filter((message) => message.type === "mcp_search");
      expect(searchMessages.length).toBe(70);
      expect(done.toolCalls.length).toBe(64);
      expectCleanExit(await worker.exited);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  test("MAX_INPUT_BYTES oversized line is rejected", async () => {
    await withWorkerFixture(async (worker) => {
      const prefix = JSON.stringify({ type: "run", code: "return 1;" });
      const paddingLength = WORKER_MAX_INPUT_BYTES + WORKER_OVER_LIMIT_EXTRA + 1024 - Buffer.byteLength(prefix, "utf8");
      await worker.sendRaw(prefix + " ".repeat(Math.max(1, paddingLength)));
      const done = await nextMessage(worker, "done");
      expect(done.ok).toBe(false);
      expect(typeof done.error).toBe("string");
      expect(done.error).toContain("exceeded limit");
      expectExit(await worker.exited, 1);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  test("stdin close mid-host-call fails the pending run without hanging", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({ type: "run", mcpServerNames: ["mcp"], code: "return await tools.mcp.echo({ value: 1 });" });
      await nextMessage(worker, "mcp_call");
      worker.child.stdin.end();
      const done = await nextMessage(worker, "done");
      expect(done.ok).toBe(false);
      expect(typeof done.error).toBe("string");
      expect(done.error).toMatch(/closed worker stdin/i);
      expectCleanExit(await worker.exited);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  test("requestHost rejects immediately after worker stdin closes without writing another call", async () => {
    await withWorkerFixture(async (worker) => {
      worker.send({
        type: "run",
        mcpServerNames: ["mcp"],
        code: 'const errors = []; for (let i = 0; i < 2; i += 1) { try { await tools.mcp.echo({ value: i }); errors.push("resolved"); } catch (e) { errors.push(String(e && e.message || e)); } } return { errors };',
      });
      const first = await nextMessage(worker, "mcp_call");
      expect(first.args?.value).toBe(0);
      worker.child.stdin.end();
      const done = await nextMessage(worker, "done");
      const errors = done.output.result.errors as string[];
      expect(errors.length).toBe(2);
      expect(errors[0]).toMatch(/closed worker stdin/i);
      expect(errors[1]).toMatch(/closed worker stdin/i);
      const calls = worker.messages.filter((message) => message.type === "mcp_call");
      expect(calls.length).toBe(1);
      expectCleanExit(await worker.exited);
    });
  }, WORKER_TEST_TIMEOUT_MS);

  workerTest(
    "glob and grep on a single file path respect pattern and include filters",
    'return { miss: await tools.glob({ pattern: "*.md", path: "notes.txt" }), hit: await tools.glob({ pattern: "*.txt", path: "notes.txt" }), grepMiss: await tools.grep({ pattern: "needle", path: "notes.txt", include: "*.md" }), grepHit: await tools.grep({ pattern: "needle", path: "notes.txt", include: "*.txt" }) };',
    ({ done }) => {
      const result = done.output.result;
      expect(result.miss.files).toEqual([]);
      expect(result.hit.files).toEqual(["notes.txt"]);
      expect(result.grepMiss.matches).toEqual([]);
      expect(result.grepHit.matches.length).toBe(2);
    },
  );

  workerTest(
    "read preserves line counts when redacting multiline PEM secrets",
    [
      'const full = await tools.read({ path: "cert-notes.txt", lineNumbers: true });',
      'const tail = await tools.read({ path: "cert-notes.txt", offset: 5, lineNumbers: true });',
      "return { full, tail };",
    ].join("\n"),
    ({ done }) => {
      const { full, tail } = done.output.result;
      expect(full.totalLines).toBe(5);
      expect(full.truncated).toBe(false);
      expect(full.content).toBe("1: [REDACTED]\n2: [REDACTED]\n3: [REDACTED]\n4: [REDACTED]\n5: visible after pem");
      expect(full.content).not.toContain("MIIEowIBAAKCAQEA");
      expect(tail.totalLines).toBe(5);
      expect(tail.truncated).toBe(false);
      expect(tail.content).toBe("5: visible after pem");
    },
    {
      prepare: (root) => {
        fs.writeFileSync(
          path.join(root, "cert-notes.txt"),
          "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890\nabcdefghijklmnopqrstuvwxyz\n-----END RSA PRIVATE KEY-----\nvisible after pem",
          "utf8",
        );
      },
    },
  );

  workerTest(
    "read preserves line counts and next_line when secret prefixes end at a newline",
    [
      'const bearer = await tools.read({ path: "bearer-cross.txt", lineNumbers: true });',
      'const authorization = await tools.read({ path: "authorization-cross.txt", lineNumbers: true });',
      'const token = await tools.read({ path: "token-cross.txt", lineNumbers: true });',
      "return { bearer, authorization, token };",
    ].join("\n"),
    ({ done }) => {
      const { bearer, authorization, token } = done.output.result;
      expect(bearer.totalLines).toBe(3);
      expect(bearer.truncated).toBe(false);
      expect(bearer.content.split("\n")).toHaveLength(3);
      expect(bearer.content).toBe("1: Bearer\n2: next_line_after_bearer\n3: final line");
      expect(bearer.content).toContain("next_line_after_bearer");
      expect(authorization.totalLines).toBe(3);
      expect(authorization.truncated).toBe(false);
      expect(authorization.content.split("\n")).toHaveLength(3);
      expect(authorization.content).toBe("1: authorization:\n2: next_line_after_authorization\n3: final line");
      expect(authorization.content).toContain("next_line_after_authorization");
      expect(token.totalLines).toBe(3);
      expect(token.truncated).toBe(false);
      expect(token.content.split("\n")).toHaveLength(3);
      expect(token.content).toBe("1: token:\n2: next_line_after_token\n3: final line");
      expect(token.content).toContain("next_line_after_token");
    },
    {
      prepare: (root) => {
        fs.writeFileSync(path.join(root, "bearer-cross.txt"), "Bearer\nnext_line_after_bearer\nfinal line", "utf8");
        fs.writeFileSync(path.join(root, "authorization-cross.txt"), "authorization:\nnext_line_after_authorization\nfinal line", "utf8");
        fs.writeFileSync(path.join(root, "token-cross.txt"), "token:\nnext_line_after_token\nfinal line", "utf8");
      },
    },
  );

  workerTest(
    "read preserves markdown separator tables and redacts lowercase BEGIN PEM blocks",
    'return await tools.read({ path: "mixed-pem.md", lineNumbers: true });',
    ({ done }) => {
      const result = done.output.result;
      expect(result.totalLines).toBe(7);
      expect(result.content).toBe(
        "1: | col A | col B |\n2: | ----- | ----- |\n3: | val 1 | val 2 |\n4: [REDACTED]\n5: [REDACTED]\n6: [REDACTED]\n7: after table",
      );
      expect(result.content).not.toContain("lowercasepemsecret123456");
    },
    {
      prepare: (root) => {
        fs.writeFileSync(
          path.join(root, "mixed-pem.md"),
          [
            "| col A | col B |",
            "| ----- | ----- |",
            "| val 1 | val 2 |",
            "-----begin private key-----",
            "lowercasepemsecret123456",
            "-----end private key-----",
            "after table",
          ].join("\r\n"),
          "utf8",
        );
      },
    },
  );

  workerTest(
    "read preserves exact line counts and identical redaction across LF and CRLF files",
    [
      'const lf = await tools.read({ path: "pem-lf.txt", lineNumbers: true });',
      'const crlf = await tools.read({ path: "pem-crlf.txt", lineNumbers: true });',
      "return { lf, crlf };",
    ].join("\n"),
    ({ done }) => {
      const { lf, crlf } = done.output.result;
      const expected =
        "1: visible before\n2: key [REDACTED] end\n3: Authorization: [REDACTED]\n4: api_key=[REDACTED]\n5: [REDACTED]\n6: [REDACTED]\n7: [REDACTED]\n8: [REDACTED]\n9: visible after pem";
      expect(lf.totalLines).toBe(9);
      expect(crlf.totalLines).toBe(9);
      expect(lf.truncated).toBe(false);
      expect(crlf.truncated).toBe(false);
      expect(lf.content.split("\n")).toHaveLength(9);
      expect(crlf.content.split("\n")).toHaveLength(9);
      expect(lf.content).toBe(expected);
      expect(crlf.content).toBe(expected);
      for (const text of [lf.content, crlf.content]) {
        expect(text).not.toContain("sk-1234567890abcdef");
        expect(text).not.toContain("supersecretvalue123");
        expect(text).not.toContain("MIIEowIBAAKCAQEA1234567890secret");
        expect(text).not.toContain("-----BEGIN");
        expect(text).not.toContain("-----END");
      }
    },
    {
      prepare: (root) => {
        const lines = [
          "visible before", "key sk-1234567890abcdef end", "Authorization: supersecretvalue123",
          "api_key=supersecretvalue123", "-----BEGIN RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA1234567890secret",
          "abcdefghijklmnopqrstuvwxyz", "-----END RSA PRIVATE KEY-----", "visible after pem",
        ];
        fs.writeFileSync(path.join(root, "pem-lf.txt"), lines.join("\n"), "utf8");
        fs.writeFileSync(path.join(root, "pem-crlf.txt"), lines.join("\r\n"), "utf8");
      },
    },
  );

  workerTest(
    "read preserves exact line counts on clean CRLF/LF files via fast path and on newline-split secret triggers",
    [
      'const cleanLf = await tools.read({ path: "clean-lf.txt", lineNumbers: true });',
      'const cleanCrlf = await tools.read({ path: "clean-crlf.txt", lineNumbers: true });',
      'const edge = await tools.read({ path: "edge.txt", lineNumbers: true });',
      "return { cleanLf, cleanCrlf, edge };",
    ].join("\n"),
    ({ done }) => {
      const { cleanLf, cleanCrlf, edge } = done.output.result;
      expect(cleanLf.totalLines).toBe(5);
      expect(cleanCrlf.totalLines).toBe(5);
      expect(cleanCrlf.content).toBe(cleanLf.content);
      expect(cleanCrlf.content).not.toContain("\r");
      expect(edge.totalLines).toBe(8);
      expect(edge.content.split("\n")).toHaveLength(8);
      expect(edge.content.split("\n")[2]).toBe("3: next-line-after-bearer");
      expect(edge.content.split("\n")[4]).toBe("5: next-line-after-auth");
      expect(edge.content.split("\n")[6]).toBe("7: next-line-after-pw");
    },
    {
      prepare: (root) => {
        const cleanLines = ["alpha line", "beta line", "gamma line", "| col1 | col2 |", "| ----- | ----- |"];
        const secretEdgeLines = [
          "before", "Bearer", "next-line-after-bearer", "Authorization:",
          "next-line-after-auth", "password=", "next-line-after-pw", "after",
        ];
        fs.writeFileSync(path.join(root, "clean-lf.txt"), cleanLines.join("\n"), "utf8");
        fs.writeFileSync(path.join(root, "clean-crlf.txt"), cleanLines.join("\r\n"), "utf8");
        fs.writeFileSync(path.join(root, "edge.txt"), secretEdgeLines.join("\r\n"), "utf8");
      },
    },
  );

  workerTest("erasable TypeScript syntax executes", "const n: number = 2; return n + 3;", ({ done }) => {
    expect(done.output.result).toBe(5);
  });

  workerTest("non-erasable TypeScript syntax is rejected", "enum E { A } return 1;", ({ done }) => {
    expect(done.diagnostic.kind).toBe("UnsupportedSyntax");
    expect(String(done.error ?? "")).toContain("enum");
  }, { ok: false });

  workerTest(
    "ArrayBuffer and typed arrays execute inside the worker",
    "const a = new ArrayBuffer(4); const v = new Uint16Array(a); v[0] = 513; const dv = new DataView(a); return { isArrayBuffer: a instanceof ArrayBuffer, byteLength: a.byteLength, v0: v[0], dv: dv.getUint16(0, true), bytes: Array.from(new Uint8Array(a)) };",
    ({ done }) => {
      expect(done.output.result).toEqual({ isArrayBuffer: true, byteLength: 4, v0: 513, dv: 513, bytes: [1, 2, 0, 0] });
    },
  );

  workerTest(
    "console.log beyond 100 calls sets logsTruncated and retains exactly the first 100 scrubbed logs",
    'for (let i = 0; i < 150; i += 1) console.log(i + " token=logsecret" + i); return "done";',
    ({ done }) => {
      expect(done.output.result).toBe("done");
      expect(done.output.logsTruncated).toBe(true);
      expect(done.output.logs).toHaveLength(100);
      expect(done.output.logs[0]).toBe("0 token=[REDACTED]");
      expect(done.output.logs[99]).toBe("99 token=[REDACTED]");
      for (const log of done.output.logs) expect(log).not.toContain("logsecret");
    },
    { env: WORKER_64K_ENV },
  );

  workerTest(
    "default **/* glob and grep match runtime path.matchesGlob semantics on normal and dot paths",
    [
      'const paths = (r) => r.files.map((f) => (typeof f === "string" ? f : f.path)).sort();',
      'const mpaths = (r) => r.matches.map((m) => m.path).sort();',
      "return {",
      '  glob: paths(await tools.glob({ pattern: "**/*", path: "probe" })),',
      '  grep: mpaths(await tools.grep({ pattern: "needle", path: "probe" })),',
      "};",
    ].join("\n"),
    ({ done }) => {
      const rels = ["visible.txt", ".hidden", "sub/visible.txt", "sub/.hidden"];
      const expected = rels.filter((rel) => path.matchesGlob(rel, "**/*")).map((rel) => `probe/${rel}`).sort();
      expect(done.output.result.glob).toEqual(expected);
      expect(done.output.result.grep).toEqual(expected);
    },
    {
      env: WORKER_64K_ENV,
      prepare: (root) => {
        writeWorkspaceFile(root, "probe/visible.txt", "needle visible\n");
        writeWorkspaceFile(root, "probe/.hidden", "needle hidden\n");
        writeWorkspaceFile(root, "probe/sub/visible.txt", "needle sub\n");
        writeWorkspaceFile(root, "probe/sub/.hidden", "needle subhidden\n");
      },
    },
  );

  test("sessionID global is visible only when supplied in the run payload", async () => {
    await withWorkerRun("return sessionID;", ({ done }) => {
      expect(done.output.result).toBe("ses_worker_test_1");
    }, { extra: { sessionID: "ses_worker_test_1" } });
    await withWorkerRun("return typeof sessionID;", ({ done }) => {
      expect(done.output.result).toBe("undefined");
    });
  }, WORKER_TEST_TIMEOUT_MS);
});

describe("iterateSafeFiles fast path parity for glob and grep", () => {
  test("glob and grep match matchesGlob semantics across starts, case, dot segments, sensitive paths, and symlinked dirs", async () => {
    await withTempDir("code-mode-escape-", async (outsideDir) => {
      await withWorkerFixture(
        async (worker, root) => {
          writeWorkspaceFile(root, "top.ts", "needle top\n");
          writeWorkspaceFile(root, "sub/lower.ts", "needle lower\n");
          writeWorkspaceFile(root, "sub/Upper.TS", "needle upper\n");
          writeWorkspaceFile(root, "sub/nested/deep.Ts", "needle deep\n");
          writeWorkspaceFile(root, "sub/.hidden.ts", "needle hiddenfile\n");
          writeWorkspaceFile(root, ".hidden.ts", "needle roothidden\n");
          writeWorkspaceFile(root, ".ts", "needle dotonly\n");
          writeWorkspaceFile(root, ".hiddenDir/inside.ts", "needle hiddendir\n");
          writeWorkspaceFile(root, "sub/.hiddenDir/inner.ts", "needle subhiddendir\n");
          writeWorkspaceFile(root, "sub/.env.ts", "needle envts\n");
          writeWorkspaceFile(root, ".git/config.ts", "needle gitconfig\n");
          writeWorkspaceFile(root, "sub/secret.key", "needle keyfile\n");
          writeWorkspaceFile(root, "sub/ExactName", "needle exact\n");
          writeWorkspaceFile(root, "ExactName", "needle rootexact\n");
          writeWorkspaceFile(root, "other/exactname", "needle exactlower\n");
          const linkPath = path.join(root, "linkout");
          fs.writeFileSync(path.join(outsideDir, "escape.ts"), "needle escape\n", "utf8");
          const linked = trySymlink(outsideDir, linkPath, "junction");
          try {
            const code = [
              "const paths = (r) => r.files.map((f) => (typeof f === 'string' ? f : f.path));",
              "const mpaths = (r) => r.matches.map((m) => m.path);",
              "return {",
              '  rootTs: paths(await tools.glob({ pattern: "**/*.ts" })),',
              '  rootTsUpperPattern: paths(await tools.glob({ pattern: "**/*.TS" })),',
              '  nestedTs: paths(await tools.glob({ pattern: "*.ts", path: "sub" })),',
              '  hiddenStartTs: paths(await tools.glob({ pattern: "*.ts", path: ".hiddenDir" })),',
              '  exactRoot: paths(await tools.glob({ pattern: "ExactName" })),',
              '  exactNested: paths(await tools.glob({ pattern: "ExactName", path: "sub" })),',
              '  exactLowerOnSub: paths(await tools.glob({ pattern: "exactname", path: "sub" })),',
              '  exactLowerOnOther: paths(await tools.glob({ pattern: "exactname", path: "other" })),',
              '  keyGlob: paths(await tools.glob({ pattern: "*.key" })),',
              '  grepRootTs: mpaths(await tools.grep({ pattern: "needle", include: "*.ts" })),',
              '  grepNestedTs: mpaths(await tools.grep({ pattern: "needle", path: "sub", include: "*.ts" })),',
              '  grepExact: mpaths(await tools.grep({ pattern: "needle exact", include: "ExactName" })),',
              '  grepKey: mpaths(await tools.grep({ pattern: "needle", include: "*.key" })),',
              "};",
            ].join("\n");
            worker.send({ type: "run", code });
            const done = await nextMessage(worker, "done");
            expect(done.ok).toBe(true);
            const result = done.output.result;
            const sorted = (values: string[]) => [...values].sort();
            // Node and Bun path.matchesGlob differ on dot segments and extension case. Parity means the
            // fast path returns exactly what path.matchesGlob returns on the worker runtime, so derive
            // the expected sets from it. Sensitive (.env.ts), .git, and symlinked candidates never match.
            const tsCandidates = ["top.ts", "sub/Upper.TS", "sub/lower.ts", "sub/nested/deep.Ts", "sub/.hidden.ts", ".hidden.ts", ".ts", ".hiddenDir/inside.ts", "sub/.hiddenDir/inner.ts"];
            const rootTs = tsCandidates.filter((rel) => path.matchesGlob(rel, "**/*.ts"));
            const rootTsUpper = tsCandidates.filter((rel) => path.matchesGlob(rel, "**/*.TS"));
            const nestedTs = tsCandidates.filter((rel) => rel.startsWith("sub/") && path.matchesGlob(rel.slice("sub/".length), "**/*.ts"));
            const sortedCases: Array<[string, string[]]> = [["rootTs", rootTs], ["rootTsUpperPattern", rootTsUpper], ["nestedTs", nestedTs], ["exactRoot", ["ExactName", "sub/ExactName"]], ["exactLowerOnOther", ["other/exactname"]], ["grepRootTs", rootTs], ["grepNestedTs", nestedTs]];
            const exactCases: Record<string, string[]> = { hiddenStartTs: [".hiddenDir/inside.ts"], exactNested: ["sub/ExactName"], exactLowerOnSub: [], keyGlob: [], grepExact: ["sub/ExactName"], grepKey: [] };
            for (const [key, expected] of sortedCases) expect(sorted(result[key])).toEqual(sorted(expected));
            for (const [key, expected] of Object.entries(exactCases)) expect(result[key]).toEqual(expected);
            if (linked) {
              expect(result.rootTs.some((p: string) => p.includes("linkout"))).toBe(false);
              expect(result.grepRootTs.some((p: string) => p.includes("linkout"))).toBe(false);
            }
            expectCleanExit(await worker.exited);
          } finally {
            if (linked) removeLink(linkPath);
          }
        },
        WORKER_64K_ENV,
      );
    });
  }, WORKER_TEST_TIMEOUT_MS);

  workerTest(
    "glob and grep under nested canonical directories block sensitive files and directories while returning safe siblings",
    [
      'const paths = (r) => r.files.map((f) => (typeof f === "string" ? f : f.path)).sort();',
      'const mpaths = (r) => r.matches.map((m) => m.path).sort();',
      "return {",
      '  tsFromRoot: paths(await tools.glob({ pattern: "**/*.ts" })),',
      '  tsFromNested: paths(await tools.glob({ pattern: "*.ts", path: "nested/proj" })),',
      '  env: paths(await tools.glob({ pattern: ".env" })),',
      '  envLocal: paths(await tools.glob({ pattern: ".env.local" })),',
      '  envExample: paths(await tools.glob({ pattern: ".env.example" })),',
      '  gitConfig: paths(await tools.glob({ pattern: "config" })),',
      '  sshKey: paths(await tools.glob({ pattern: "id_rsa" })),',
      '  awsCreds: paths(await tools.glob({ pattern: "credentials" })),',
      '  serviceAccount: paths(await tools.glob({ pattern: "service-account-prod.json" })),',
      '  tokenJson: paths(await tools.glob({ pattern: "token.json" })),',
      '  tfstate: paths(await tools.glob({ pattern: "terraform.tfstate" })),',
      '  pem: paths(await tools.glob({ pattern: "*.pem" })),',
      '  grepTs: mpaths(await tools.grep({ pattern: "needle", include: "*.ts" })),',
      '  grepNestedTs: mpaths(await tools.grep({ pattern: "needle", path: "nested/proj", include: "*.ts" })),',
      '  grepEnvExample: mpaths(await tools.grep({ pattern: "needle", include: ".env.example" })),',
      '  grepEnv: mpaths(await tools.grep({ pattern: "needle", include: ".env" })),',
      '  grepEnvLocal: mpaths(await tools.grep({ pattern: "needle", include: ".env.local" })),',
      '  grepGitConfig: mpaths(await tools.grep({ pattern: "needle", include: "config" })),',
      '  grepSshKey: mpaths(await tools.grep({ pattern: "needle", include: "id_rsa" })),',
      '  grepAwsCreds: mpaths(await tools.grep({ pattern: "needle", include: "credentials" })),',
      '  grepJson: mpaths(await tools.grep({ pattern: "needle", include: "*.json" })),',
      '  grepTfstate: mpaths(await tools.grep({ pattern: "needle", include: "terraform.tfstate" })),',
      '  grepPem: mpaths(await tools.grep({ pattern: "needle", include: "*.pem" })),',
      "};",
    ].join("\n"),
    ({ done }) => {
      const result = done.output.result;
      const expectedTs = ["nested/proj/keep.ts", "nested/proj/nested/deep/util.ts"];
      const envExample = ["nested/proj/.env.example"];
      const expected: Record<string, unknown> = {
        tsFromRoot: expectedTs, tsFromNested: expectedTs, env: [], envLocal: [], envExample, gitConfig: [], sshKey: [], awsCreds: [], serviceAccount: [], tokenJson: [], tfstate: [], pem: [],
        grepTs: expectedTs, grepNestedTs: expectedTs, grepEnvExample: envExample, grepEnv: [], grepEnvLocal: [], grepGitConfig: [], grepSshKey: [], grepAwsCreds: [], grepJson: [], grepTfstate: [], grepPem: [],
      };
      for (const [key, value] of Object.entries(expected)) expect(result[key]).toEqual(value);
    },
    {
      env: WORKER_64K_ENV,
      prepare: (root) => {
        writeWorkspaceFile(root, "nested/proj/keep.ts", "needle keep\n");
        writeWorkspaceFile(root, "nested/proj/nested/deep/util.ts", "needle deep\n");
        writeWorkspaceFile(root, "nested/proj/.env.example", "needle envexample\n");
        writeWorkspaceFile(root, "nested/proj/.env", "needle env\n");
        writeWorkspaceFile(root, "nested/proj/.env.local", "needle envlocal\n");
        writeWorkspaceFile(root, "nested/proj/.git/config", "needle gitconfig\n");
        writeWorkspaceFile(root, "nested/proj/.ssh/id_rsa", "needle sshkey\n");
        writeWorkspaceFile(root, "nested/proj/.aws/credentials", "needle awscreds\n");
        writeWorkspaceFile(root, "nested/proj/service-account-prod.json", "needle sacct\n");
        writeWorkspaceFile(root, "nested/proj/token.json", "needle token\n");
        writeWorkspaceFile(root, "nested/proj/terraform.tfstate", "needle tfstate\n");
        writeWorkspaceFile(root, "nested/proj/cert.pem", "needle pem\n");
        writeWorkspaceFile(root, "nested/proj/nested/deep/.env", "needle deepenv\n");
        writeWorkspaceFile(root, "nested/proj/nested/deep/server.pem", "needle deeppem\n");
        writeWorkspaceFile(root, "nested/proj/nested/deep/token.json", "needle deeptoken\n");
      },
    },
  );

  workerTest(
    "the .gemini/config/skills exception works from explicit starts and nested walks while blocking sensitive entries",
    [
      'const paths = (r) => r.files.map((f) => (typeof f === "string" ? f : f.path)).sort();',
      'const mpaths = (r) => r.matches.map((m) => m.path).sort();',
      "const out = {};",
      'out.skillsTs = paths(await tools.glob({ pattern: "**/*.ts", path: ".gemini/config/skills" }));',
      'out.nestedTs = paths(await tools.glob({ pattern: "*.ts", path: ".gemini/config/skills/nested" }));',
      'out.fileStart = paths(await tools.glob({ pattern: "*.ts", path: ".gemini/config/skills/keep.ts" }));',
      'out.rootTs = paths(await tools.glob({ pattern: "**/*.ts" }));',
      'out.env = paths(await tools.glob({ pattern: ".env", path: ".gemini/config/skills" }));',
      'out.tokenJson = paths(await tools.glob({ pattern: "token.json", path: ".gemini/config/skills" }));',
      'out.pem = paths(await tools.glob({ pattern: "*.pem", path: ".gemini/config/skills" }));',
      'out.envExample = paths(await tools.glob({ pattern: ".env.example", path: ".gemini/config/skills" }));',
      'out.nestedCreds = paths(await tools.glob({ pattern: "credentials", path: ".gemini/config/skills/nested" }));',
      'out.grepTs = mpaths(await tools.grep({ pattern: "needle", path: ".gemini/config/skills", include: "*.ts" }));',
      'out.grepEnv = mpaths(await tools.grep({ pattern: "needle", path: ".gemini/config/skills", include: ".env" }));',
      'out.grepToken = mpaths(await tools.grep({ pattern: "needle", path: ".gemini/config/skills", include: "token.json" }));',
      'out.grepPem = mpaths(await tools.grep({ pattern: "needle", path: ".gemini/config/skills", include: "*.pem" }));',
      'out.grepEnvExample = mpaths(await tools.grep({ pattern: "needle", path: ".gemini/config/skills", include: ".env.example" }));',
      'out.configDenied = null;',
      'try { await tools.glob({ pattern: "**/*.ts", path: ".gemini/config" }); out.configDenied = "resolved"; } catch (e) { out.configDenied = String(e && e.message || e); }',
      'out.skillEnvDenied = null;',
      'try { await tools.glob({ pattern: "*.env", path: ".gemini/config/skills/.env" }); out.skillEnvDenied = "resolved"; } catch (e) { out.skillEnvDenied = String(e && e.message || e); }',
      "return out;",
    ].join("\n"),
    ({ done }) => {
      const result = done.output.result;
      const expectedTs = [".gemini/config/skills/keep.ts", ".gemini/config/skills/nested/inner.ts"];
      const innerTs = [".gemini/config/skills/nested/inner.ts"];
      const envExample = [".gemini/config/skills/.env.example"];
      const expected: Record<string, unknown> = {
        skillsTs: expectedTs, nestedTs: innerTs, fileStart: [".gemini/config/skills/keep.ts"], rootTs: [], env: [], tokenJson: [], pem: [],
        envExample, nestedCreds: [], grepTs: expectedTs, grepEnv: [], grepToken: [], grepPem: [], grepEnvExample: envExample,
      };
      for (const [key, value] of Object.entries(expected)) expect(result[key]).toEqual(value);
      expect(result.configDenied).toContain("sensitive");
      expect(result.skillEnvDenied).toContain("sensitive");
    },
    {
      env: WORKER_64K_ENV,
      prepare: (root) => {
        writeWorkspaceFile(root, ".gemini/config/skills/keep.ts", "needle keep\n");
        writeWorkspaceFile(root, ".gemini/config/skills/notes.md", "needle notes\n");
        writeWorkspaceFile(root, ".gemini/config/skills/.env.example", "needle envexample\n");
        writeWorkspaceFile(root, ".gemini/config/skills/.env", "needle env\n");
        writeWorkspaceFile(root, ".gemini/config/skills/token.json", "needle token\n");
        writeWorkspaceFile(root, ".gemini/config/skills/cert.pem", "needle pem\n");
        writeWorkspaceFile(root, ".gemini/config/skills/nested/inner.ts", "needle inner\n");
        writeWorkspaceFile(root, ".gemini/config/skills/nested/.env", "needle nestedenv\n");
        writeWorkspaceFile(root, ".gemini/config/skills/nested/credentials", "needle creds\n");
        writeWorkspaceFile(root, ".gemini/config/other.ts", "needle other\n");
      },
    },
  );

  test("symlinked directories and files remain skipped in walks and validated when used as explicit starts", async () => {
    await withTempDir("code-mode-link-", async (outsideDir) => {
      await withWorkerFixture(
        async (worker, root) => {
          writeWorkspaceFile(root, "real/sub/keep.ts", "needle keep\n");
          writeWorkspaceFile(root, "real/sub/nested/inner.ts", "needle inner\n");
          writeWorkspaceFile(root, "real/sub/.env", "needle env\n");
          writeWorkspaceFile(root, "real/sub/token.json", "needle token\n");
          writeWorkspaceFile(root, "sensitive/.env", "needle rootenv\n");
          writeWorkspaceFile(root, "sensitive/token.json", "needle roottoken\n");
          fs.writeFileSync(path.join(outsideDir, "escape.ts"), "needle escape\n", "utf8");
          const linkdir = path.join(root, "linkdir");
          const linkout = path.join(root, "linkout");
          const linkFile = path.join(root, "link.ts");
          const linkEnv = path.join(root, "link.env");
          const dirLinkCreated = trySymlink(path.join(root, "real", "sub"), linkdir, "junction");
          const outsideLinkCreated = trySymlink(outsideDir, linkout, "junction");
          const fileLinkCreated = trySymlink(path.join(root, "real", "sub", "keep.ts"), linkFile);
          const sensitiveLinkCreated = trySymlink(path.join(root, "sensitive", ".env"), linkEnv);
          try {
            const code = [
              'const paths = (r) => r.files.map((f) => (typeof f === "string" ? f : f.path)).sort();',
              'const mpaths = (r) => r.matches.map((m) => m.path).sort();',
              "const out = {};",
              'out.walkTs = paths(await tools.glob({ pattern: "**/*.ts" }));',
              'out.grepTs = mpaths(await tools.grep({ pattern: "needle", include: "*.ts" }));',
              'out.dirLinkStart = paths(await tools.glob({ pattern: "*.ts", path: "linkdir" }));',
              'out.dirLinkGrep = mpaths(await tools.grep({ pattern: "needle", path: "linkdir", include: "*.ts" }));',
              'out.dirLinkEnv = paths(await tools.glob({ pattern: ".env", path: "linkdir" }));',
              'out.outsideStart = null;',
              'try { await tools.glob({ pattern: "**/*.ts", path: "linkout" }); out.outsideStart = "resolved"; } catch (e) { out.outsideStart = String(e && e.message || e); }',
              ...(fileLinkCreated ? ['out.fileStart = paths(await tools.glob({ pattern: "*.ts", path: "link.ts" }));'] : []),
              ...(sensitiveLinkCreated
                ? [
                    'out.sensitiveStart = null;',
                    'try { await tools.glob({ pattern: "**/*.ts", path: "link.env" }); out.sensitiveStart = "resolved"; } catch (e) { out.sensitiveStart = String(e && e.message || e); }',
                  ]
                : []),
              "return out;",
            ].join("\n");
            worker.send({ type: "run", code });
            const done = await nextMessage(worker, "done");
            expect(done.ok).toBe(true);
            expect(dirLinkCreated).toBe(true);
            expect(outsideLinkCreated).toBe(true);
            const result = done.output.result;
            const expectedTs = ["real/sub/keep.ts", "real/sub/nested/inner.ts"];
            for (const key of ["walkTs", "grepTs", "dirLinkStart", "dirLinkGrep"]) expect(result[key]).toEqual(expectedTs);
            expect(result.dirLinkEnv).toEqual([]);
            expect(result.outsideStart).toContain("outside the workspace");
            if (fileLinkCreated) expect(result.fileStart).toEqual(["real/sub/keep.ts"]);
            if (sensitiveLinkCreated) expect(result.sensitiveStart).toContain("sensitive");
            expectCleanExit(await worker.exited);
          } finally {
            for (const link of [linkdir, linkout, linkFile, linkEnv]) removeLink(link);
          }
        },
        WORKER_64K_ENV,
      );
    });
  }, WORKER_TEST_TIMEOUT_MS);

  test("prefix-rooted glob and grep honor static prefixes, braces, missing dirs, symlinks, sensitive and ignored dirs", async () => {
    await withTempDir("code-mode-prefix-link-", async (outsideDir) => {
      await withWorkerFixture(
        async (worker, root) => {
          writeWorkspaceFile(root, "src/a.ts", "needle a\n");
          writeWorkspaceFile(root, "src/b.mjs", "needle b\n");
          writeWorkspaceFile(root, "src/nested/c.ts", "needle c\n");
          writeWorkspaceFile(root, "src/nested/d.txt", "needle d\n");
          writeWorkspaceFile(root, "other/e.ts", "needle e\n");
          writeWorkspaceFile(root, "src/.env.ts", "needle envts\n");
          writeWorkspaceFile(root, "src/.git/hidden.ts", "needle githidden\n");
          writeWorkspaceFile(root, "node_modules/pkg/index.ts", "needle pkg\n");
          const linkPath = path.join(root, "src", "linkout");
          fs.writeFileSync(path.join(outsideDir, "escape.ts"), "needle escape\n", "utf8");
          const linked = trySymlink(outsideDir, linkPath, "junction");
          try {
            const code = [
              'const paths = (r) => r.files.map((f) => (typeof f === "string" ? f : f.path)).sort();',
              'const mpaths = (r) => r.matches.map((m) => m.path).sort();',
              "return {",
              '  srcTs: paths(await tools.glob({ pattern: "src/**/*.ts" })),',
              '  srcTopTs: paths(await tools.glob({ pattern: "src/*.ts" })),',
              '  srcBrace: paths(await tools.glob({ pattern: "src/**/*.{ts,mjs}" })),',
              '  braceAll: paths(await tools.glob({ pattern: "**/*.{ts,mjs}" })),',
              '  nestedFromSrcPath: paths(await tools.glob({ pattern: "nested/**/*.ts", path: "src" })),',
              '  missingPrefix: await tools.glob({ pattern: "missing/**/*.ts" }),',
              '  gitPrefix: paths(await tools.glob({ pattern: ".git/**/*.ts" })),',
              '  srcGitPrefix: paths(await tools.glob({ pattern: "src/.git/**/*.ts" })),',
              '  ignoredPrefix: paths(await tools.glob({ pattern: "node_modules/**/*.ts" })),',
              '  linkPrefix: paths(await tools.glob({ pattern: "src/linkout/**/*.ts" })),',
              '  grepSrcTs: mpaths(await tools.grep({ pattern: "needle", include: "src/**/*.ts" })),',
              '  grepMissing: await tools.grep({ pattern: "needle", include: "missing/**/*.ts" }),',
              '  grepBrace: mpaths(await tools.grep({ pattern: "needle", include: "src/**/*.{ts,mjs}" })),',
              "};",
            ].join("\n");
            worker.send({ type: "run", code });
            const done = await nextMessage(worker, "done");
            expect(done.ok).toBe(true);
            const result = done.output.result;
            const srcTs = ["src/a.ts", "src/nested/c.ts"];
            const braceTs = ["src/a.ts", "src/b.mjs", "src/nested/c.ts"];
            const expected: Record<string, unknown> = {
              srcTs, srcTopTs: ["src/a.ts"], srcBrace: braceTs, braceAll: ["other/e.ts", ...braceTs], nestedFromSrcPath: ["src/nested/c.ts"], missingPrefix: { files: [], truncated: false },
              gitPrefix: [], srcGitPrefix: [], ignoredPrefix: [], linkPrefix: [], grepSrcTs: srcTs, grepMissing: { matches: [], truncated: false, skippedFiles: 0 }, grepBrace: braceTs,
            };
            for (const [key, value] of Object.entries(expected)) expect(result[key]).toEqual(value);
            if (linked) {
              expect(result.srcTs.some((p: string) => p.includes("linkout"))).toBe(false);
              expect(result.braceAll.some((p: string) => p.includes("linkout"))).toBe(false);
            }
            expectCleanExit(await worker.exited);
          } finally {
            if (linked) removeLink(linkPath);
          }
        },
        WORKER_64K_ENV,
      );
    });
  }, WORKER_TEST_TIMEOUT_MS);
});

describe("code-mode-mcp polish: search shorthand, read/glob/grep, and warnings", () => {
  test("search(string) shorthand and tools.search alias forward a query object to the host", async () => {
    for (const [code, value] of [
      ['return await search("weather tools");', [{ server: "builtin", tool: "read" }]],
      ['return await tools.search("weather tools");', [{ server: "fake", tool: "get_weather" }]],
    ] as const) {
      await withWorkerFixture(async (worker) => {
        worker.send({ type: "run", code });
        const searchMessage = await nextMessage(worker, "mcp_search");
        expect(searchMessage.query).toBe("weather tools");
        worker.send({ type: "mcp_response", id: searchMessage.id, ok: true, value });
        const done = await nextMessage(worker, "done");
        expect(done.ok).toBe(true);
        expect(done.output.result).toEqual(value);
      });
    }
    await withWorkerFixture(async (worker) => {
      worker.send({ type: "run", mcpServerNames: ["search"], code: 'return await tools.search.echo({ value: 9 });' });
      const call = await nextMessage(worker, "mcp_call");
      expect(call.server).toBe("search");
      expect(call.tool).toBe("echo");
      worker.send({ type: "mcp_response", id: call.id, ok: true, value: { echoed: 9 } });
      const done = await nextMessage(worker, "done");
      expect(done.output.result).toEqual({ echoed: 9 });
    });
  }, WORKER_TEST_TIMEOUT_MS);

  workerTest(
    "unknown tools namespace misses rank closest matches and list a bounded available set",
    [
      "const out = {};",
      'try { await tools.reed({}); out.reed = "resolved"; } catch (e) { out.reed = String(e && e.message || e); }',
      'try { await tools.nope.some_tool({}); out.missedMember = "resolved"; } catch (e) { out.missedMember = String(e && e.message || e); }',
      'try { await tools.read.extra({}); out.builtinMember = "resolved"; } catch (e) { out.builtinMember = String(e && e.message || e); }',
      "return out;",
    ].join("\n"),
    ({ done }) => {
      const result = done.output.result;
      expect(result.reed).toContain("Unknown tool: tools.reed");
      expect(result.reed).toContain("Did you mean tools.read");
      expect(result.reed).toContain("Available:");
      expect(result.reed).toContain("more");
      expect(result.missedMember).toContain("Unknown tool: tools.nope.some_tool");
      expect(result.missedMember).toContain("Did you mean");
      expect(result.missedMember).toContain("Available:");
      expect(result.builtinMember).toContain("Unknown tool: tools.read.extra");
      expect(done.diagnostic).toBeUndefined();
    },
  );

  workerTest(
    "tools.read lists directories without sensitive entries, pages with next, and adds next for truncated files",
    [
      'const first = await tools.read({ path: "sub", limit: 2 });',
      'const second = await tools.read({ path: "sub", offset: first.next, limit: 2 });',
      'const file = await tools.read({ path: "notes.txt", offset: 1, limit: 2 });',
      "return { first, second, file };",
    ].join("\n"),
    ({ done }) => {
      const { first, second, file } = done.output.result;
      expect(first.path).toBe("sub");
      expect(first.entries).toEqual(["a.txt", "b.txt"]);
      expect(first.totalEntries).toBe(3);
      expect(first.truncated).toBe(true);
      expect(first.next).toBe(3);
      expect(JSON.stringify(first.entries)).not.toContain(".env");
      expect(second.entries).toEqual(["nested"]);
      expect(second.totalEntries).toBe(3);
      expect(second.truncated).toBe(false);
      expect(second.next).toBeUndefined();
      expect(file.content).toBe("alpha\nneedle one");
      expect(file.truncated).toBe(true);
      expect(file.next).toBe(3);
    },
    {
      prepare: (root) => {
        fs.mkdirSync(path.join(root, "sub", "nested"), { recursive: true });
        writeWorkspaceFile(root, "sub/a.txt", "a");
        writeWorkspaceFile(root, "sub/b.txt", "b");
        writeWorkspaceFile(root, "sub/.env", "SECRET=1");
      },
    },
  );

  workerTest(
    "tools.read missing paths offer tiered did-you-mean suggestions and the nearest existing parent",
    [
      "const out = {};",
      'try { out.case = (await tools.read({ path: "NOTES.TXT" })).path; } catch (e) { out.case = String(e && e.message || e); }',
      'for (const [key, p] of [["stem", "notes.md"], ["substring", "otes.txt"], ["edit", "notez.txt"]]) { try { await tools.read({ path: p }); out[key] = "resolved"; } catch (e) { out[key] = String(e && e.message || e); } }',
      'try { await tools.read({ path: "missingDir/notes.txt" }); out.parent = "resolved"; } catch (e) { out.parent = String(e && e.message || e); }',
      "return out;",
    ].join("\n"),
    ({ done }) => {
      const result = done.output.result;
      if (process.platform === "linux") {
        expect(result.case).toBe("Path not found: NOTES.TXT. Did you mean notes.txt?");
      } else {
        expect(result.case).toBe("notes.txt");
      }
      for (const key of ["stem", "substring", "edit"]) {
        expect(result[key]).toContain("Path not found:");
        expect(result[key]).toContain("Did you mean");
        expect(result[key]).toContain("notes.txt");
      }
      expect(result.parent).toContain("Path not found: missingDir/notes.txt");
      expect(result.parent).toContain("Nearest existing parent:");
      expect(result.parent).toContain("contains:");
    },
  );

  workerTest(
    "tools.glob and tools.grep missing paths match read recovery, reject sensitive paths, and keep workspace escapes fail-closed",
    [
      "const out = {};",
      'try { await tools.glob({ pattern: "*.txt", path: "notes.md" }); out.globMissing = "resolved"; } catch (e) { out.globMissing = String(e && e.message || e); }',
      'try { await tools.grep({ pattern: "needle", path: "missingDir/notes.txt" }); out.grepMissing = "resolved"; } catch (e) { out.grepMissing = String(e && e.message || e); }',
      `try { out.globCanonical = (await tools.glob({ pattern: "*.txt", path: "don't.txt" })).files; } catch (e) { out.globCanonical = String(e && e.message || e); }`,
      `try { out.grepCanonical = (await tools.grep({ pattern: "needle", path: "don't.txt" })).matches.map((m) => m.path); } catch (e) { out.grepCanonical = String(e && e.message || e); }`,
      'out.globEnv = null;',
      'try { await tools.glob({ pattern: "*", path: ".env" }); out.globEnv = "resolved"; } catch (e) { out.globEnv = String(e && e.message || e); }',
      'out.grepEnv = null;',
      'try { await tools.grep({ pattern: "needle", path: ".env" }); out.grepEnv = "resolved"; } catch (e) { out.grepEnv = String(e && e.message || e); }',
      'out.globGit = null;',
      'try { await tools.glob({ pattern: "*", path: ".git" }); out.globGit = "resolved"; } catch (e) { out.globGit = String(e && e.message || e); }',
      'out.grepGit = null;',
      'try { await tools.grep({ pattern: "needle", path: ".git/config" }); out.grepGit = "resolved"; } catch (e) { out.grepGit = String(e && e.message || e); }',
      'out.globEscape = null;',
      'try { await tools.glob({ pattern: "*.txt", path: "../outside.txt" }); out.globEscape = "resolved"; } catch (e) { out.globEscape = String(e && e.message || e); }',
      'out.grepEscape = null;',
      'try { await tools.grep({ pattern: "needle", path: "../outside.txt" }); out.grepEscape = "resolved"; } catch (e) { out.grepEscape = String(e && e.message || e); }',
      "return out;",
    ].join("\n"),
    ({ done }) => {
      const result = done.output.result;
      expect(result.globMissing).toContain("Path not found: notes.md");
      expect(result.globMissing).toContain("Did you mean");
      expect(result.globMissing).toContain("notes.txt");
      expect(result.grepMissing).toContain("Path not found: missingDir/notes.txt");
      expect(result.grepMissing).toContain("Nearest existing parent:");
      expect(result.globCanonical).toEqual(["don\u2019t.txt"]);
      expect(result.grepCanonical).toEqual(["don\u2019t.txt"]);
      expect(result.globEnv).toContain("sensitive");
      expect(result.grepEnv).toContain("sensitive");
      expect(result.globGit).toContain("sensitive");
      expect(result.grepGit).toContain("sensitive");
      expect(result.globEscape).toContain("outside the workspace");
      expect(result.grepEscape).toContain("outside the workspace");
      expect(result.globEnv).not.toBe("resolved");
      expect(result.grepEnv).not.toBe("resolved");
      expect(result.globGit).not.toBe("resolved");
      expect(result.grepGit).not.toBe("resolved");
      expect(result.globEscape).not.toBe("resolved");
      expect(result.grepEscape).not.toBe("resolved");
    },
    {
      prepare: (root) => {
        writeWorkspaceFile(root, "don\u2019t.txt", "needle curly content\n");
        writeWorkspaceFile(root, ".git/config", "needle gitconfig\n");
      },
    },
  );

  workerTest(
    "tools.glob honours limit, tools.grep windows long lines, and psychoscript warnings are forwarded",
    [
      'const limited = await tools.glob({ pattern: "*.txt", limit: 2 });',
      'const clamped = await tools.glob({ pattern: "*.txt", limit: 0 });',
      'const longGrep = await tools.grep({ pattern: "needle", path: "large.txt" });',
      'const shortGrep = await tools.grep({ pattern: "needle", path: "notes.txt", maxMatchesPerFile: 1 });',
      "Promise.reject(new Error(\"warn-boom-secret\"));",
      'const longMatch = longGrep.matches[0] || {};',
      'const shortMatch = shortGrep.matches[0] || {};',
      "return { limited, clamped, longCount: longGrep.matches.length, longTruncatedLine: longMatch.truncatedLine || null, longMatchesInLine: longMatch.matchesInLine || 0, longTextLength: longMatch.text ? longMatch.text.length : -1, longHasNeedle: longMatch.text ? longMatch.text.includes(\"needle\") : false, shortText: shortMatch.text || null, shortTruncatedLine: shortMatch.truncatedLine || null };",
    ].join("\n"),
    ({ done }) => {
      const result = done.output.result;
      expect(result.limited.files).toEqual(["large.txt", "multi.txt"]);
      expect(result.limited.truncated).toBe(true);
      expect(result.clamped.files).toHaveLength(1);
      expect(result.clamped.truncated).toBe(true);
      expect(result.longCount).toBe(1);
      expect(result.longTruncatedLine).toBe(true);
      expect(result.longMatchesInLine).toBe(1);
      expect(result.longHasNeedle).toBe(true);
      expect(result.longTextLength).toBeLessThanOrEqual(1006);
      expect(result.shortText).toBe("needle one");
      expect(result.shortTruncatedLine).toBeNull();
      expect(Array.isArray(done.output.warnings)).toBe(true);
      expect(done.output.warnings.length).toBeGreaterThan(0);
      expect(JSON.stringify(done.output.warnings)).toContain("warn-boom-secret");
    },
    { env: { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "4096" } },
  );
});

describe("code-mode-mcp polish2: depth, fetch bytes, read paging, canonical recovery, typo tiers", () => {
  workerTest(
    "deep values beyond 40 nesting levels execute under maxValueDepth 256",
    "let v = { leaf: 1 }; for (let i = 0; i < 80; i += 1) { v = { next: v }; } return v;",
    ({ done }) => {
      let depth = 0;
      let current: any = done.output.result;
      while (current && typeof current === "object") {
        depth += 1;
        if ("leaf" in current) break;
        current = current.next;
      }
      expect(depth).toBeGreaterThan(40);
      expect(current.leaf).toBe(1);
    },
  );

  workerTest(
    "read strips BOM, supports negative offset tail and positive past-end tail",
    [
      'const bom = await tools.read({ path: "bom.txt" });',
      'const tail = await tools.read({ path: "notes.txt", offset: -2 });',
      'const tailClamped = await tools.read({ path: "notes.txt", offset: -100, limit: 2 });',
      'const pastEnd = await tools.read({ path: "notes.txt", offset: 999, limit: 2 });',
      'const head = await tools.read({ path: "notes.txt", offset: 1, limit: 2 });',
      "return { bom, tail, tailClamped, pastEnd, head };",
    ].join("\n"),
    ({ done }) => {
      const { bom, tail, tailClamped, pastEnd, head } = done.output.result;
      expect(bom.content.startsWith("\uFEFF")).toBe(false);
      expect(bom.content).toBe("bomline\nsecond line\nthird\n");
      expect(tail.tail).toBe(true);
      expect(tail.content).toBe("gamma\n");
      expect(tail.totalLines).toBe(6);
      expect(tail.truncated).toBe(false);
      expect(tailClamped.tail).toBe(true);
      expect(tailClamped.content).toBe("alpha\nneedle one");
      expect(tailClamped.truncated).toBe(true);
      expect(tailClamped.next).toBe(3);
      expect(pastEnd.tail).toBe(true);
      expect(pastEnd.content).toBe("gamma\n");
      expect(pastEnd.truncated).toBe(false);
      expect(head.tail).toBeUndefined();
      expect(head.content).toBe("alpha\nneedle one");
    },
    {
      prepare: (root) => {
        fs.writeFileSync(path.join(root, "bom.txt"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("bomline\nsecond line\nthird\n", "utf8")]));
      },
    },
  );

  test(
    "read caps oversized single lines with an excerpt and oversized metadata",
    async () => {
      await withWorkerFixture(
        async (worker, root) => {
          fs.writeFileSync(path.join(root, "minified.txt"), "a".repeat(2_500) + "\nshort\n", "utf8");
          worker.send({ type: "run", code: 'const r = await tools.read({ path: "minified.txt", limit: 1 }); return r;' });
          const done = await worker.next((message) => message.type === "done");
          expect(done.ok).toBe(true);
          const result = done.output.result;
          expect(result.oversized).toEqual([{ line: 1, bytes: 2_500, excerpt: "a".repeat(2_000) }]);
          expect(result.content.length).toBeGreaterThan(2_000);
          expect(result.content.slice(0, 2_000)).toBe("a".repeat(2_000));
          expect(result.content).toContain("truncated");
          expect(result.content).not.toContain("a".repeat(2_001));
          expect(result.totalLines).toBe(3);
          expect(result.truncated).toBe(true);
          expect(result.next).toBe(2);
        },
        {
          OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "8192",
          OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "8192",
        },
      );
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  workerTest(
    "read recovers a single canonical filename match, refuses sensitive files, and rejects ambiguity",
    [
      "const out = {};",
      'try { out.curly = (await tools.read({ path: "don\'t.txt" })).content; } catch (e) { out.curly = String(e && e.message || e); }',
      'try { out.nbsp = (await tools.read({ path: "a b.txt" })).content; } catch (e) { out.nbsp = String(e && e.message || e); }',
      'try { await tools.read({ path: "secret\'s.key" }); out.sensitive = "resolved"; } catch (e) { out.sensitive = String(e && e.message || e); }',
      'try { await tools.read({ path: "x\'y.txt" }); out.ambiguous = "resolved"; } catch (e) { out.ambiguous = String(e && e.message || e); }',
      "return out;",
    ].join("\n"),
    ({ done }) => {
      const result = done.output.result;
      expect(result.curly).toContain("curly apostrophe content");
      expect(result.nbsp).toContain("nbsp content");
      expect(result.sensitive).toContain("sensitive");
      expect(result.sensitive).not.toContain("SECRETKEYDATA");
      expect(result.sensitive).not.toBe("resolved");
      expect(result.ambiguous).toContain("Path not found:");
      expect(result.ambiguous).not.toBe("resolved");
    },
    {
      prepare: (root) => {
        fs.writeFileSync(path.join(root, "don\u2019t.txt"), "curly apostrophe content\n", "utf8");
        fs.writeFileSync(path.join(root, "a\u00A0b.txt"), "nbsp content\n", "utf8");
        fs.writeFileSync(path.join(root, "secret\u2019s.key"), "SECRETKEYDATA\n", "utf8");
        fs.writeFileSync(path.join(root, "x\u2018y.txt"), "left quote content\n", "utf8");
        fs.writeFileSync(path.join(root, "x\u2019y.txt"), "right quote content\n", "utf8");
      },
    },
  );

  workerTest(
    "missing-file typo suggestions are gated by requested stem length",
    [
      "const out = {};",
      ...[["short", "ac.txt"], ["midOne", "wxaz.txt"], ["midTwo", "waaz.txt"], ["longOne", "longnane.txt"], ["longTwo", "longnaxy.txt"]].map(
        ([key, p]) => `try { await tools.read({ path: ${JSON.stringify(p)} }); out.${key} = "resolved"; } catch (e) { out.${key} = String(e && e.message || e); }`,
      ),
      "return out;",
    ].join("\n"),
    ({ done }) => {
      const result = done.output.result;
      expect(result.short).toContain("Path not found: ac.txt");
      expect(result.short).not.toContain("ab.txt");
      expect(result.short).not.toContain("Did you mean");
      expect(result.midOne).toContain("Did you mean");
      expect(result.midOne).toContain("wxyz.txt");
      expect(result.midTwo).toContain("Path not found: waaz.txt");
      expect(result.midTwo).not.toContain("wxyz.txt");
      expect(result.longOne).toContain("longname.txt");
      expect(result.longTwo).toContain("longname.txt");
    },
    {
      prepare: (root) => {
        fs.writeFileSync(path.join(root, "ab.txt"), "ab content\n", "utf8");
        fs.writeFileSync(path.join(root, "wxyz.txt"), "wxyz content\n", "utf8");
        fs.writeFileSync(path.join(root, "longname.txt"), "longname content\n", "utf8");
      },
    },
  );

  workerTest(
    "grep handles small (<= 64 KB), large (> 64 KB), binary, and multiline files without double-open regressions",
    [
      'const small = await tools.grep({ pattern: "target small", path: "small-grep.txt", contextLines: 1 });',
      'const large = await tools.grep({ pattern: "target large", path: "large-grep.txt", contextLines: 1 });',
      'const bin = await tools.grep({ pattern: "aaaa", path: "large-binary.dat" });',
      'const multi = await tools.grep({ pattern: "foo\\\\s+bar", path: "multi.txt", multiline: true });',
      "return { small, large, bin, multi };",
    ].join("\n"),
    ({ done }) => {
      const res = done.output.result;
      expect(res.small.matches).toHaveLength(1);
      expect(res.small.matches[0]).toMatchObject({ path: "small-grep.txt", line: 2, text: "target small", before: ["first"], after: ["third"] });
      expect(res.large.matches).toHaveLength(1);
      expect(res.large.matches[0].path).toBe("large-grep.txt");
      expect(res.large.matches[0].line).toBe(1_101);
      expect(res.large.matches[0].text).toBe("target large line");
      expect(res.large.matches[0].before).toHaveLength(1);
      expect(res.large.matches[0].after).toHaveLength(1);
      expect(res.bin.matches).toEqual([]);
      expect(res.bin.skippedFiles).toBe(1);
      expect(res.multi.matches).toHaveLength(1);
      expect(res.multi.matches[0].line).toBe(2);
    },
    {
      prepare: (root) => {
        fs.writeFileSync(path.join(root, "small-grep.txt"), "first\ntarget small\nthird\n", "utf8");
        const largeLines = Array.from({ length: 1_200 }, (_, i) =>
          i === 1_100 ? "target large line" : `padding-line-${String(i).padStart(4, "0")}-${"a".repeat(60)}`,
        );
        fs.writeFileSync(path.join(root, "large-grep.txt"), largeLines.join("\n") + "\n", "utf8");
        const bigBinary = Buffer.alloc(70_000, 0x61);
        bigBinary[100] = 0;
        fs.writeFileSync(path.join(root, "large-binary.dat"), bigBinary);
      },
      env: { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536", OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "262144" },
    },
  );

  workerTest(
    "read windowed redaction redacts multiline PEM secrets spanning into the requested slice on large files",
    'return await tools.read({ path: "windowed-pem.txt", offset: 150, limit: 5, lineNumbers: true });',
    ({ done }) => {
      const res = done.output.result;
      expect(res.totalLines).toBe(300);
      expect(res.truncated).toBe(true);
      expect(res.next).toBe(155);
      expect(res.content).toBe("150: [REDACTED]\n151: [REDACTED]\n152: plain-line-152\n153: plain-line-153\n154: plain-line-154");
      expect(res.content).not.toContain("MIIEowIBAAKCAQEA");
    },
    {
      prepare: (root) => {
        const lines: string[] = [];
        for (let i = 1; i <= 300; i += 1) {
          if (i === 148) lines.push("-----BEGIN RSA PRIVATE KEY-----");
          else if (i === 149) lines.push("MIIEowIBAAKCAQEA_SECRET_LINE_149");
          else if (i === 150) lines.push("MIIEowIBAAKCAQEA_SECRET_LINE_150");
          else if (i === 151) lines.push("-----END RSA PRIVATE KEY-----");
          else lines.push(`plain-line-${i}`);
        }
        fs.writeFileSync(path.join(root, "windowed-pem.txt"), lines.join("\n"), "utf8");
      },
      env: { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536", OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "262144" },
    },
  );

  workerTest(
    "grep stops at limit across many files and skips binary extensions",
    'return await tools.grep({ pattern: "needle", limit: 5 });',
    ({ done }) => {
      expect(done.output.result.matches).toHaveLength(5);
      expect(done.output.result.truncated).toBe(true);
      expect(done.output.result.matches.every((m: any) => m.path.endsWith(".txt"))).toBe(true);
    },
    {
      prepare: (root) => {
        for (let i = 0; i < 30; i += 1) {
          fs.writeFileSync(path.join(root, `match-${String(i).padStart(2, "0")}.txt`), `alpha needle line ${i}\n`, "utf8");
        }
        fs.writeFileSync(path.join(root, "image.png"), "needle inside fake png\n", "utf8");
      },
      env: { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536", OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "262144" },
    },
  );
});

describe("scrubSecrets pattern equivalence and secret memoization", () => {
  test("every credential pattern family still scrubs", () => {
    const cases: Array<readonly [string, string]> = [
      ["-----BEGIN RSA PRIVATE KEY-----\nMIIsecret1234567890abcdef\n-----END RSA PRIVATE KEY----- tail", "MIIsecret1234567890abcdef"],
      ["see https://user:pass123@example.com/x end", "pass123"],
      ["see https://tok3nValue123@example.com/x end", "tok3nValue123"],
      ["https://a.test/?token=abc123456&page=2&sig=xyz789", "abc123456"],
      ["https://a.test/?token=abc123456&page=2&sig=xyz789", "xyz789"],
      ["Authorization Bearer abcdefghijklmnop", "abcdefghijklmnop"],
      ["Cookie: session=abc123456789", "session=abc123456789"],
      ["x-api-key: abcdef123456789", "abcdef123456789"],
      ["jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123 end", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"],
      ["oauth ya29.AbCdEfGhij123456 end", "ya29.AbCdEfGhij123456"],
      ["refresh 1//0gAbCdEfGhij123456 end", "1//0gAbCdEfGhij123456"],
      ["key sk-1234567890abcdef end", "sk-1234567890abcdef"],
      ["google AIzaSyD1234567890abcd end", "AIzaSyD1234567890abcd"],
      ["gh ghp_1234567890abcdefghij end", "ghp_1234567890abcdefghij"],
      ["pat github_pat_1234567890abcdefghijklmnop end", "github_pat_1234567890abcdefghijklmnop"],
      ["stripe sk_live_1234567890abcd end", "sk_live_1234567890abcd"],
      ["npm npm_1234567890abcdef end", "npm_1234567890abcdef"],
      ["hf hf_1234567890abcdef end", "hf_1234567890abcdef"],
      ["gl glpat-1234567890abcdef end", "glpat-1234567890abcdef"],
      ["aws AKIAIOSFODNN7EXAMPLE end", "AKIAIOSFODNN7EXAMPLE"],
      ["slack xoxb-1234567890-abcdef end", "xoxb-1234567890-abcdef"],
      ["password=hunter2secret end", "hunter2secret"],
      ["token: abc123secret end", "abc123secret"],
      ['api_key="quoted secret value" end', "quoted secret value"],
      ["MY_SECRET=topsecretvalue end", "topsecretvalue"],
      ["client_secret: xyzsecret123 end", "xyzsecret123"],
    ];
    for (const [input, forbidden] of cases) {
      const out = scrubSecrets(input);
      expect(out).not.toContain(forbidden);
      expect(out).toContain("[REDACTED]");
      expect(scrubSecrets(out)).toBe(out);
    }
    expect(scrubSecrets("https://a.test/?page=2&other=abc")).toBe("https://a.test/?page=2&other=abc");
  });

  test("scrubSecrets memoizes the sorted secret list per input list", () => {
    const secrets = ["short-secret", "a-much-longer-secret-value"];
    const text = "leak a-much-longer-secret-value and short-secret here";
    const out = scrubSecrets(text, secrets);
    expect(out).toBe("leak [REDACTED] and [REDACTED] here");
    expect(scrubSecrets(text, secrets)).toBe(out);
    expect(scrubSecrets(out, secrets)).toBe(out);
    expect(scrubSecrets("other-secret-value", ["other-secret-value"])).toBe("[REDACTED]");
    expect(scrubSecrets("other-secret-value", secrets)).toBe("other-secret-value");
    const setSecrets = new Set(["set-secret-value"]);
    expect(scrubSecrets("x set-secret-value y", setSecrets)).toBe("x [REDACTED] y");
    expect(scrubSecrets("x set-secret-value y", setSecrets)).toBe("x [REDACTED] y");
    expect(scrubSecrets("plain", [])).toBe("plain");
    expect(scrubSecrets("plain")).toBe("plain");
    expect(scrubSecrets("", secrets)).toBe("");
    expect(scrubSecrets("abc123456", [42 as any, "", "abc123456"])).toBe("[REDACTED]");
  });

  test("scrubSecrets cache tracks in-place same-length array and Set mutations and skips other iterables", () => {
    const arr = ["first-secret-value"];
    expect(scrubSecrets("first-secret-value", arr)).toBe("[REDACTED]");
    arr[0] = "second-secret-value";
    expect(scrubSecrets("second-secret-value", arr)).toBe("[REDACTED]");
    expect(scrubSecrets("first-secret-value", arr)).toBe("first-secret-value");
    const set = new Set(["set-first-secret"]);
    expect(scrubSecrets("set-first-secret", set)).toBe("[REDACTED]");
    set.delete("set-first-secret");
    set.add("set-second-secret");
    expect(set.size).toBe(1);
    expect(scrubSecrets("set-second-secret", set)).toBe("[REDACTED]");
    expect(scrubSecrets("set-first-secret", set)).toBe("set-first-secret");
    const makeIterable = () => ({
      *[Symbol.iterator]() {
        yield "iter-secret-value";
        yield "iter-second-secret";
      },
    });
    expect(scrubSecrets("x iter-secret-value and iter-second-secret y", makeIterable())).toBe("x [REDACTED] and [REDACTED] y");
    expect(scrubSecrets("x iter-secret-value and iter-second-secret y", makeIterable())).toBe("x [REDACTED] and [REDACTED] y");
    function* gen() {
      yield "gen-secret-value";
    }
    expect(scrubSecrets("gen-secret-value", gen())).toBe("[REDACTED]");
  });
});

describe("resolvePinnedTarget DNS cache", () => {
  test("caches public lookups within the TTL, revalidates on every call, and never caches private results as allowed", async () => {
    const origLookup = dns.lookup;
    let calls = 0;
    let mode = "public";
    dns.lookup = (async () => {
      calls += 1;
      return mode === "public" ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "10.0.0.1", family: 4 }];
    }) as any;
    try {
      const stamp = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
      const okHost = `cache-ok-${stamp}.example`;
      const first = await resolvePinnedTarget(`https://${okHost}/x`);
      const second = await resolvePinnedTarget(`https://${okHost}/y`);
      expect(first.address).toBe("93.184.216.34");
      expect(second.address).toBe("93.184.216.34");
      expect(calls).toBe(1);
      const privateHost = `cache-private-${stamp}.example`;
      mode = "private";
      const blocked = await resolvePinnedTarget(`https://${privateHost}/x`).then(() => null, (e: unknown) => e);
      expect(blocked).toBeInstanceOf(Error);
      expect(String((blocked as Error).message)).toContain("blocked a private address");
      expect(calls).toBe(2);
      mode = "public";
      const recovered = await resolvePinnedTarget(`https://${privateHost}/x`);
      expect(recovered.address).toBe("93.184.216.34");
      expect(calls).toBe(3);
      const again = await resolvePinnedTarget(`https://${privateHost}/y`);
      expect(again.address).toBe("93.184.216.34");
      expect(calls).toBe(3);
    } finally {
      dns.lookup = origLookup;
    }
  });
});

describe("grep context scrubbing and long-line match counting", () => {
  workerTest(
    "overlapping context windows scrub shared lines once with correct before and after content",
    'return await tools.grep({ pattern: "needle", path: "overlap.txt", contextLines: 2 });',
    ({ done }) => {
      const result = done.output.result;
      expect(result.matches).toHaveLength(3);
      expect(result.matches.map((m: any) => m.text)).toEqual(["needle one", "needle two", "needle three"]);
      expect(result.matches[0].before).toEqual(["context alpha"]);
      expect(result.matches[0].after).toEqual(["Bearer [REDACTED]", "needle two"]);
      expect(result.matches[1].before).toEqual(["needle one", "Bearer [REDACTED]"]);
      expect(result.matches[1].after).toEqual(["token=[REDACTED]", "needle three"]);
      expect(result.matches[2].before).toEqual(["needle two", "token=[REDACTED]"]);
      expect(result.matches[2].after).toEqual(["context omega"]);
      expect(JSON.stringify(result)).not.toContain("abcdefghijklmnop");
      expect(JSON.stringify(result)).not.toContain("supersecretvalue123");
    },
    {
      prepare: (root) => {
        fs.writeFileSync(
          path.join(root, "overlap.txt"),
          ["context alpha", "needle one", "Bearer abcdefghijklmnop", "needle two", "token=supersecretvalue123", "needle three", "context omega"].join("\n") + "\n",
          "utf8",
        );
      },
    },
  );

  workerTest(
    "multiline long-line entries keep accurate matchesInLine without disturbing later matches",
    'return await tools.grep({ pattern: "needle", path: "multi-long.txt", multiline: true });',
    ({ done }) => {
      const matches = done.output.result.matches;
      expect(matches).toHaveLength(3);
      expect(matches[0].truncatedLine).toBe(true);
      expect(matches[0].matchesInLine).toBe(2);
      expect(matches[1].matchesInLine).toBe(2);
      expect(matches[2].line).toBe(2);
      expect(matches[2].text).toBe("needle final");
      expect(matches[2].matchesInLine).toBeUndefined();
    },
    {
      prepare: (root) => {
        const longLine = "needle " + "x".repeat(1200) + " needle";
        fs.writeFileSync(path.join(root, "multi-long.txt"), [longLine, "needle final"].join("\n") + "\n", "utf8");
      },
      env: { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536", OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "8192" },
    },
  );

  workerTest(
    "line-mode long lines in multiple files each report accurate matchesInLine",
    'return await tools.grep({ pattern: "needle", path: "longdir", include: "*.txt" });',
    ({ done }) => {
      const matches = [...done.output.result.matches].sort((x: any, y: any) => x.path.localeCompare(y.path));
      expect(matches).toHaveLength(2);
      expect(matches.map((m: any) => m.matchesInLine)).toEqual([3, 3]);
      expect(matches.every((m: any) => m.truncatedLine === true)).toBe(true);
    },
    {
      prepare: (root) => {
        const dir = path.join(root, "longdir");
        fs.mkdirSync(dir);
        const longLine = "needle " + "y".repeat(1200) + " needle needle";
        fs.writeFileSync(path.join(dir, "a.txt"), longLine + "\n", "utf8");
        fs.writeFileSync(path.join(dir, "b.txt"), longLine + "\n", "utf8");
      },
      env: { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536", OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "8192" },
    },
  );
});

describe("code-mode parallel walker under the Node worker", () => {
  const NODE_WORKER_BINARY = (() => {
    try {
      const result = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8", windowsHide: true, shell: false });
      const resolved = typeof result.stdout === "string" ? result.stdout.trim() : "";
      if (result.status === 0 && resolved) return resolved;
    } catch {}
    return resolveCodeModeRuntimeDiagnostic().path ?? "node";
  })();

  const writeFixtureFile = (root: string, rel: string, content = "needle\n"): void => writeWorkspaceFile(root, rel, content);

  async function withNodeWorkerFixture(setup: (root: string) => void, run: (worker: WorkerHandle, root: string) => Promise<void>): Promise<void> {
    await withTempDir("code-mode-node-worker-", async (root) => {
      setup(root);
      const worker = startWorker(root, { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536", OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "4096" }, NODE_WORKER_BINARY);
      try { await run(worker, root); } finally {
        try { worker.child.kill("SIGKILL"); } catch {}
        await worker.exited;
        try { fs.rmSync(path.join(root, "linkdir"), { force: true }); } catch {}
      }
    });
  }

  async function runNodeCode(worker: WorkerHandle, code: string): Promise<any> {
    worker.send({ type: "run", code });
    const done = await nextMessage(worker, "done");
    expectCleanExit(await worker.exited);
    expect(done.ok).toBe(true);
    return done;
  }

  function nodeWorkerTest(name: string, setup: (root: string) => void, code: string, check: (result: any, done: any) => void): void {
    test(name, () => withNodeWorkerFixture(setup, async (worker) => {
      const done = await runNodeCode(worker, code);
      check(done.output.result, done);
    }), WORKER_TEST_TIMEOUT_MS);
  }

  nodeWorkerTest(
    "skips ignored directories and ignored regular files in glob and grep, and multiline grep stats inside the scan",
    (root) => {
      writeFixtureFile(root, "a.txt");
      writeFixtureFile(root, "keep.md", "hello\n");
      writeFixtureFile(root, "multi.txt", "foo\nbar\n");
      writeFixtureFile(root, "sub/keep.txt");
      writeFixtureFile(root, "dist/in.txt");
      writeFixtureFile(root, "node_modules/pkg/x.txt");
      writeFixtureFile(root, "build/y.txt");
      writeFixtureFile(root, "sub/dist/z.txt");
      writeFixtureFile(root, "target");
      writeFixtureFile(root, "sub/coverage");
    },
    [
      WALKER_PARITY_GLOB_GREP_CODE,
      'const globAll = await tools.glob({ pattern: "**/*" });',
      'const multi = await tools.grep({ pattern: "foo\\\\s+bar", multiline: true, path: "multi.txt" });',
      "return { globTxt, globAll, grepPaths: grep.matches.map((m) => m.path).sort(), multi };",
    ].join("\n"),
    (result) => {
      expectWalkerParity(result, { globTxtFiles: ["a.txt", "multi.txt", "sub/keep.txt"], grepPaths: ["a.txt", "sub/keep.txt"] });
      expect(result.globAll.files).toEqual(["a.txt", "keep.md", "multi.txt", "sub/keep.txt"]);
      expect(result.multi.matches).toHaveLength(1);
      expect(result.multi.matches[0].path).toBe("multi.txt");
      expect(result.multi.matches[0].text).toBe("foo\nbar");
    },
  );

  nodeWorkerTest(
    "never prunes a start directory named dist while still ignoring nested dist below it",
    (root) => {
      writeFixtureFile(root, "dist/d.txt");
      writeFixtureFile(root, "dist/sub/e.txt");
      writeFixtureFile(root, "dist/dist/f.txt");
    },
    [
      'const glob = await tools.glob({ pattern: "*.txt", path: "dist" });',
      'const grep = await tools.grep({ pattern: "needle", path: "dist", include: "*.txt" });',
      "return { glob, grepPaths: grep.matches.map((m) => m.path).sort() };",
    ].join("\n"),
    (result) => {
      expect(result.glob.files).toEqual(["dist/d.txt", "dist/sub/e.txt"]);
      expect(result.grepPaths).toEqual(["dist/d.txt", "dist/sub/e.txt"]);
    },
  );

  {
    let junctionCreated = false;
    let fileLinkCreated = false;
    nodeWorkerTest(
      "skips symlinked directories and junctions without descending into them",
      (root) => {
        writeFixtureFile(root, "real/a.txt");
        writeFixtureFile(root, "real/b.txt");
        try {
          fs.symlinkSync(path.join(root, "real"), path.join(root, "linkdir"), "junction");
          junctionCreated = true;
        } catch {}
        try {
          fs.symlinkSync(path.join(root, "real", "a.txt"), path.join(root, "link.txt"));
          fileLinkCreated = true;
        } catch {}
      },
      [
        'const glob = await tools.glob({ pattern: "*.txt" });',
        'const grep = await tools.grep({ pattern: "needle", include: "*.txt" });',
        "return { glob, grepPaths: grep.matches.map((m) => m.path).sort() };",
      ].join("\n"),
      (result) => {
        expect(junctionCreated).toBe(true);
        expect(result.glob.files).toEqual(["real/a.txt", "real/b.txt"]);
        expect(result.grepPaths).toEqual(["real/a.txt", "real/b.txt"]);
        if (fileLinkCreated) expect(result.glob.files).not.toContain("link.txt");
      },
    );
  }

  nodeWorkerTest(
    "dotfiles follow Node glob semantics for explicit dot segments, and brace globs match alternatives",
    (root) => {
      writeFixtureFile(root, ".hidden.txt");
      writeFixtureFile(root, "visible.txt");
      writeFixtureFile(root, "sub/.hidden2.txt");
      writeFixtureFile(root, ".github/workflows/ci.yml", "name: ci\n");
      writeFixtureFile(root, ".github/workflows/ci.yaml", "name: ci\n");
      writeFixtureFile(root, "src/a.ts");
      writeFixtureFile(root, "src/b.js");
      writeFixtureFile(root, "src/c.md", "hello\n");
    },
    [
      'const txt = await tools.glob({ pattern: "*.txt" });',
      'const hiddenExact = await tools.glob({ pattern: ".hidden.txt" });',
      'const ymlExplicit = await tools.glob({ pattern: ".github/**/*.yml" });',
      'const ymlStar = await tools.glob({ pattern: "**/*.yml" });',
      'const brace = await tools.glob({ pattern: "*.{ts,js}" });',
      'const srcBrace = await tools.glob({ pattern: "src/*.{ts,js}" });',
      "return { txt, hiddenExact, ymlExplicit, ymlStar, brace, srcBrace };",
    ].join("\n"),
    (result) => {
      expect(result.txt.files).toEqual(["visible.txt"]);
      expect(result.hiddenExact.files).toEqual([".hidden.txt"]);
      expect(result.ymlExplicit.files).toEqual([".github/workflows/ci.yml"]);
      expect(result.ymlStar.files).toEqual([]);
      expect(result.brace.files).toEqual(["src/a.ts", "src/b.js"]);
      expect(result.srcBrace.files).toEqual(["src/a.ts", "src/b.js"]);
    },
  );

  nodeWorkerTest(
    "includeStats controls returned stats, sortBy mtime orders deterministically, and truncation slices after sorting",
    (root) => {
      const now = Date.now();
      const put = (rel: string, content: string, ageMs: number) => {
        writeFixtureFile(root, rel, content);
        const when = new Date(now - ageMs);
        fs.utimesSync(path.join(root, ...rel.split("/")), when, when);
      };
      put("a.txt", "aa\n", 300_000);
      put("b.txt", "bbbb\n", 200_000);
      put("c.txt", "c\n", 100_000);
      put("sub/d.txt", "ddddd\n", 400_000);
    },
    [
      'const statsFalse = await tools.glob({ pattern: "a.txt", includeStats: false });',
      'const statsTrue = await tools.glob({ pattern: "a.txt", includeStats: true });',
      'const mtime = await tools.glob({ pattern: "*.txt", sortBy: "mtime" });',
      'const mtimeStats = await tools.glob({ pattern: "*.txt", sortBy: "mtime", includeStats: true });',
      'const limited = await tools.glob({ pattern: "*.txt", limit: 2 });',
      'const limitedAgain = await tools.glob({ pattern: "*.txt", limit: 2 });',
      "return { statsFalse, statsTrue, mtime, mtimeStats, limited, limitedAgain };",
    ].join("\n"),
    (result) => {
      expect(result.statsFalse.files).toEqual(["a.txt"]);
      expect(result.statsTrue.files).toHaveLength(1);
      expect(result.statsTrue.files[0].path).toBe("a.txt");
      expect(result.statsTrue.files[0].size).toBe(3);
      expect(typeof result.statsTrue.files[0].mtimeMs).toBe("number");
      expect(result.mtime.files).toEqual(["c.txt", "b.txt", "a.txt", "sub/d.txt"]);
      expect(result.mtimeStats.files.map((f: any) => f.path)).toEqual(["c.txt", "b.txt", "a.txt", "sub/d.txt"]);
      const mtimes = result.mtimeStats.files.map((f: any) => f.mtimeMs);
      expect(mtimes).toEqual([...mtimes].sort((x: number, y: number) => y - x));
      expect(result.limited.files).toEqual(["a.txt", "b.txt"]);
      expect(result.limited.truncated).toBe(true);
      expect(result.limitedAgain).toEqual(result.limited);
    },
  );

  const embedded = { text: "a\"b\nline2\\slash é", arr: [1, "two", true, null], nested: { n: 42 } };
  nodeWorkerTest(
    "worker done output embedded from the validated JSON string preserves nested values",
    () => {},
    "return " + JSON.stringify(embedded) + ";",
    (result, done) => {
      expect(result).toEqual(embedded);
      expect(done.toolCalls).toEqual([]);
    },
  );

  nodeWorkerTest(
    "erasable TypeScript with a trailing single-line comment and no trailing newline executes under the Node worker",
    () => {},
    "const n: number = 42; return n; // trailing comment",
    (result) => {
      expect(result).toBe(42);
    },
  );

  test("executeCodeModeScript onOutputJson receives JSON matching the direct output shape", async () => {
    await withTempDir("code-mode-output-json-", async (root) => {
      const bridge = { search: async () => [], call: async () => ({}) };
      const base = { workspaceRoot: root, timeoutMs: 5_000, maxOutputBytes: 1024 * 1024, maxFileBytes: 1024 * 1024, maxToolCalls: 1_000, code: "return { ok: true, text: 'héllo' };", mcpServerNames: [] as string[] };
      const direct = await executeCodeModeScript(base, bridge, undefined);
      expect(direct.output.result).toEqual({ ok: true, text: "héllo" });
      let captured = "";
      const viaCallback = await executeCodeModeScript({ ...base, onOutputJson: (json: string) => { captured = json; } }, bridge, undefined);
      expect(viaCallback.output).toBeUndefined();
      expect(JSON.parse(captured)).toEqual(direct.output);
    });
  });
});

const WALKER_PARITY_GLOB_GREP_CODE = [
  'const globTxt = await tools.glob({ pattern: "*.txt" });',
  'const grep = await tools.grep({ pattern: "needle" });',
].join("\n");

function expectWalkerParity(result: any, expected: { readonly globTxtFiles: readonly string[]; readonly grepPaths: readonly string[] }): void {
  expect(result.globTxt.files).toEqual([...expected.globTxtFiles]);
  expect(result.grepPaths).toEqual([...expected.grepPaths]);
}

describe("code-mode unified walker under the Bun runtime", () => {
  const writeBunFixtureFile = (root: string, rel: string, content = "needle\n"): void => writeWorkspaceFile(root, rel, content);

  async function runBunCode(root: string, code: string): Promise<any> {
    expect(typeof process.versions?.bun).toBe("string");
    return (await runDirectScript(root, code, { maxFileBytes: 4_096 })).output.result;
  }

  async function withBunFixture(setup: (root: string) => void, run: (root: string) => Promise<void>): Promise<void> {
    await withTempDir("code-mode-bun-worker-", async (root) => {
      setup(root);
      try { await run(root); } finally { try { fs.rmSync(path.join(root, "linkdir"), { force: true }); } catch {} }
    });
  }

  function bunWorkerTest(name: string, setup: (root: string) => void, code: string, check: (result: any, root: string) => void | Promise<void>): void {
    test(name, () => withBunFixture(setup, async (root) => {
      await check(await runBunCode(root, code), root);
    }), WORKER_TEST_TIMEOUT_MS);
  }

  bunWorkerTest(
    "returns nested glob and grep matches while skipping ignored directories and binary extensions, respects includeStats, and never prunes a start directory named dist",
    (root) => {
      writeBunFixtureFile(root, "a.txt");
      writeBunFixtureFile(root, "keep.md", "hello\n");
      writeBunFixtureFile(root, "sub/keep.txt");
      writeBunFixtureFile(root, "sub/nested/deep.txt");
      writeBunFixtureFile(root, "image.png");
      writeBunFixtureFile(root, "node_modules/pkg/x.txt");
      writeBunFixtureFile(root, "dist/in.txt");
      writeBunFixtureFile(root, "dist/d.txt");
      writeBunFixtureFile(root, "dist/sub/e.txt");
      writeBunFixtureFile(root, "dist/dist/f.txt");
      writeBunFixtureFile(root, "sub/dist/z.txt");
    },
    [
      WALKER_PARITY_GLOB_GREP_CODE,
      'const globStats = await tools.glob({ pattern: "a.txt", includeStats: true });',
      'const globNoStats = await tools.glob({ pattern: "a.txt", includeStats: false });',
      'const distStart = await tools.glob({ pattern: "*.txt", path: "dist" });',
      "return { globTxt, globStats, globNoStats, grepPaths: grep.matches.map((m) => m.path).sort(), skippedFiles: grep.skippedFiles, distStart };",
    ].join("\n"),
    (result) => {
      expectWalkerParity(result, {
        globTxtFiles: ["a.txt", "sub/keep.txt", "sub/nested/deep.txt"],
        grepPaths: ["a.txt", "sub/keep.txt", "sub/nested/deep.txt"],
      });
      expect(result.skippedFiles).toBeGreaterThanOrEqual(1);
      expect(result.globNoStats.files).toEqual(["a.txt"]);
      expect(result.globStats.files).toHaveLength(1);
      expect(result.globStats.files[0].path).toBe("a.txt");
      expect(result.globStats.files[0].size).toBe(7);
      expect(typeof result.globStats.files[0].mtimeMs).toBe("number");
      expect(result.distStart.files).toEqual(["dist/d.txt", "dist/in.txt", "dist/sub/e.txt"]);
    },
  );

  {
    let junctionCreated = false;
    let fileLinkCreated = false;
    bunWorkerTest(
      "skips symlinked directories and files where the platform supports creating them",
      (root) => {
        writeBunFixtureFile(root, "real/a.txt");
        writeBunFixtureFile(root, "real/b.txt");
        try {
          fs.symlinkSync(path.join(root, "real"), path.join(root, "linkdir"), "junction");
          junctionCreated = true;
        } catch {}
        try {
          fs.symlinkSync(path.join(root, "real", "a.txt"), path.join(root, "link.txt"));
          fileLinkCreated = true;
        } catch {}
      },
      [
        'const glob = await tools.glob({ pattern: "*.txt" });',
        'const grep = await tools.grep({ pattern: "needle", include: "*.txt" });',
        "return { glob, grepPaths: grep.matches.map((m) => m.path).sort() };",
      ].join("\n"),
      (result) => {
        expect(result.glob.files).toEqual(["real/a.txt", "real/b.txt"]);
        expect(result.grepPaths).toEqual(["real/a.txt", "real/b.txt"]);
        if (junctionCreated) expect(result.glob.files).not.toContain("linkdir/a.txt");
        if (fileLinkCreated) expect(result.glob.files).not.toContain("link.txt");
      },
    );
  }

  bunWorkerTest(
    "enforces workspace containment and sensitive path filtering",
    (root) => {
      writeBunFixtureFile(root, "a.txt");
      writeBunFixtureFile(root, "deploy.pem");
      writeBunFixtureFile(root, "sub/keep.txt");
    },
    [
      'const globAll = await tools.glob({ pattern: "**/*" });',
      'const grep = await tools.grep({ pattern: "needle" });',
      "return { globAll, grepPaths: grep.matches.map((m) => m.path).sort() };",
    ].join("\n"),
    async (result, root) => {
      expect(result.globAll.files).toEqual(["a.txt", "sub/keep.txt"]);
      expect(result.grepPaths).toEqual(["a.txt", "sub/keep.txt"]);
      const traversal = await runBunCode(root, 'return await tools.glob({ pattern: "../*.txt" });').catch((e: unknown) => e);
      expect(traversal).toBeInstanceOf(DiagnosticError);
      const traversalError = traversal as DiagnosticError & { readonly diagnostic: { readonly kind: string } };
      expect(traversalError.diagnostic.kind).toBe("ToolFailure");
      expect(String(traversalError.message)).toContain("cannot contain '..'");
      const outside = await runBunCode(root, 'return await tools.glob({ pattern: "*.txt", path: "../.." });').catch((e: unknown) => e);
      expect(outside).toBeInstanceOf(DiagnosticError);
      expect(String((outside as DiagnosticError).message)).toContain("outside the workspace");
    },
  );
});

describe("createGlobPrecheck", () => {
  test("skips non-matching files for simple extensions and literal basenames without dropping matchesGlob hits", () => {
    const samples = [
      "a.ts",
      "src/nested/foo.ts",
      "src/nested/FOO.TS",
      "src/nested/types.d.ts",
      "src/nested/a.js",
      "src/nested/package.json",
      "src/nested/PACKAGE.JSON",
      "src/nested/tsconfig.json",
      "src/nested/README.md",
      "src/nested/ts",
      "src/nested/.ts",
    ];
    for (const pattern of ["**/*.ts", "**/*.TS", "**/*.d.ts", "**/package.json", "**/README.md"]) {
      const precheck = createGlobPrecheck(pattern);
      expect(typeof precheck).toBe("function");
      for (const rel of samples) {
        if (path.matchesGlob(rel, pattern)) {
          expect(precheck!(path.posix.basename(rel))).toBe(true);
        }
      }
    }
    const tsPrecheck = createGlobPrecheck("**/*.ts")!;
    expect(tsPrecheck("a.js")).toBe(false);
    expect(tsPrecheck("a.tsx")).toBe(false);
    expect(tsPrecheck("ts")).toBe(false);
    expect(tsPrecheck("foo.ts")).toBe(true);
    expect(tsPrecheck("FOO.TS")).toBe(true);

    const basePrecheck = createGlobPrecheck("**/package.json")!;
    expect(basePrecheck("tsconfig.json")).toBe(false);
    expect(basePrecheck("package.json")).toBe(true);
    expect(basePrecheck("PACKAGE.JSON")).toBe(true);
  });

  test("returns undefined for metacharacter, extglob, and non-recursive patterns", () => {
    for (const pattern of [
      "**/*.{ts,js}",
      "**/[a-z].ts",
      "**/*.t?",
      "**/*.@(ts|js)",
      "**/*.+(ts)",
      "**/*.!(js)",
      "**/*",
      "**/*.*",
      "src/*.ts",
      "src/sub/file.ts",
      "**/*.ts/bar",
    ]) {
      expect(createGlobPrecheck(pattern)).toBeUndefined();
    }
  });
});

describe("htmlToMarkdown fast-path guards preserve output", () => {
  test("plain text without tags, entities, NBSP, or NUL is unchanged", () => {
    expect(htmlToMarkdown("<p>plain text only</p>")).toBe("plain text only");
    expect(htmlToMarkdown("just plain")).toBe("just plain");
    expect(htmlToText("<p>plain text only</p>")).toBe("plain text only");
  });

  test("literal NBSP and named or numeric entities decode exactly", () => {
    expect(htmlToMarkdown("<p>a\u00a0b</p>")).toBe("a b");
    expect(htmlToText("<p>a\u00a0b</p>")).toBe("a b");
    expect(htmlToMarkdown("<p>a&nbsp;b&#160;c&#xA0;d&#xa0;e</p>")).toBe("a b c d e");
    expect(htmlToText("<p>a&#160;b</p>")).toBe("a b");
    expect(htmlToMarkdown("<p>&#65;&#x41;</p>")).toBe("AA");
    expect(htmlToText("<p>a&#1114112;b</p>")).toBe("ab");
    expect(htmlToMarkdown("<p>&unknown;</p>")).toBe("&unknown;");
    expect(htmlToMarkdown("<p>&amp; &lt; &gt; &quot; &#39; &apos;</p>")).toBe("& < > \" ' '");
  });

  test("uppercase tags, links, code, and breaks convert as before", () => {
    expect(htmlToMarkdown("<P>Hi <STRONG>bold</STRONG> <EM>em</EM></P>")).toBe("Hi **bold** *em*");
    expect(htmlToMarkdown('<p><A HREF="https://example.com/x">link</A> <CODE>x=1</CODE></p>')).toBe("[link](https://example.com/x) `x=1`");
    expect(htmlToMarkdown("<p>a<BR>b</p>")).toBe("a\nb");
  });

  test("literal and encoded NUL placeholder tokens leave no NUL sentinel", () => {
    const literal = htmlToMarkdown("<p>a \u0000IC0\u0000 b</p><pre>code</pre>");
    expect(literal).not.toContain("\u0000");
    expect(literal).toContain("a b");
    expect(literal).toContain("```\ncode\n```");
    const encoded = htmlToMarkdown("<p>a &#0;IC0&#0; b</p><pre>code</pre>");
    expect(encoded).not.toContain("\u0000");
    expect(encoded).toContain("a b");
    const mdToken = htmlToMarkdown("<p>a \u0000MD0\u0000 b</p>");
    expect(mdToken).not.toContain("\u0000");
    expect(mdToken).toBe("a  b");
  });

  test("uppercase tables and lists and pre blocks keep exact formatting", () => {
    expect(htmlToMarkdown("<TABLE><TR><TH>K&amp;1</TH></TR><TR><TD>a&nbsp;b</TD></TR></TABLE>")).toContain("| K&1 |\n| --- |\n| a b |");
    expect(htmlToMarkdown("<UL><LI>one</LI><LI>two &amp; three</LI></UL>")).toBe("- one\n- two & three");
    expect(htmlToMarkdown("<OL><LI>one</LI><LI>two</LI></OL>")).toBe("1. one\n2. two");
    expect(htmlToMarkdown('<PRE><CODE class="language-ts">const a = 1 &lt; 2;\nconst b = 2;</CODE></PRE>')).toBe("```ts\nconst a = 1 < 2;\nconst b = 2;\n```");
    expect(htmlToMarkdown("<pre>a\u00a0b\nc&#160;d</pre>")).toBe("```\na b\nc d\n```");
  });
});

describe("tools.read index-window slicing parity with split", () => {
  test(
    "matches split-based window slicing on empty, LF, CRLF, mixed, trailing-newline, windowed, past-EOF, negative, zero-offset, and limit 0 reads",
    async () => {
      const many = Array.from({ length: 300 }, (_v, i) => `line-${i + 1}`).join("\n");
      const texts: Record<string, string> = {
        "empty.txt": "",
        "lf.txt": "alpha\nbeta\ngamma",
        "lf-trailing.txt": "alpha\nbeta\ngamma\n",
        "crlf.txt": "alpha\r\nbeta\r\ngamma\r\n",
        "mixed.txt": "alpha\nbeta\r\ngamma\ndelta\r\n",
        "lone-cr.txt": "alpha\rbeta\ngamma",
        "many.txt": many,
      };
      const code = [
        "const out = {};",
        'out.empty = await tools.read({ path: "empty.txt" });',
        'out.emptyLimit0 = await tools.read({ path: "empty.txt", limit: 0 });',
        'out.lf = await tools.read({ path: "lf.txt" });',
        'out.lfSlice = await tools.read({ path: "lf.txt", offset: 2, limit: 1 });',
        'out.lfOffset0 = await tools.read({ path: "lf.txt", offset: 0, limit: 2 });',
        'out.lfPastEof = await tools.read({ path: "lf.txt", offset: 999, limit: 2 });',
        'out.lfNegative = await tools.read({ path: "lf.txt", offset: -2 });',
        'out.limit0 = await tools.read({ path: "lf.txt", limit: 0 });',
        'out.trailing = await tools.read({ path: "lf-trailing.txt" });',
        'out.crlf = await tools.read({ path: "crlf.txt" });',
        'out.mixed = await tools.read({ path: "mixed.txt" });',
        'out.loneCr = await tools.read({ path: "lone-cr.txt" });',
        'out.windowMid = await tools.read({ path: "many.txt", offset: 100, limit: 10 });',
        'out.windowNearEnd = await tools.read({ path: "many.txt", offset: 295, limit: 10 });',
        'out.windowPastEof = await tools.read({ path: "many.txt", offset: 9999, limit: 5 });',
        'out.windowNegative = await tools.read({ path: "many.txt", offset: -7, limit: 3 });',
        'out.windowOffset0 = await tools.read({ path: "many.txt", offset: 0, limit: 4 });',
        'out.lineNumbers = await tools.read({ path: "crlf.txt", offset: 2, limit: 2, lineNumbers: true });',
        "return out;",
      ].join("\n");
      await withWorkerRun(
        code,
        ({ done }) => {
          const result = done.output.result;
          const expectedRead = (text: string, offset = 1, rawLimit = 2_000) => {
            const rawLines = text.split(/\r?\n/);
            const totalLines = rawLines.length;
            const limit = Math.min(20_000, Math.max(1, Math.floor(rawLimit)));
            let startOffset = offset, tail = false;
            if (offset < 0) { startOffset = Math.max(1, totalLines + offset + 1); tail = true; }
            else if (offset > totalLines && totalLines > 0) { startOffset = Math.max(1, totalLines - limit + 1); tail = true; }
            const startIdx = startOffset - 1, endIdx = Math.min(totalLines, startIdx + limit);
            const selected = rawLines.slice(startIdx, endIdx);
            const truncated = startIdx + selected.length < totalLines;
            return {
              content: selected.join("\n"),
              totalLines,
              truncated,
              ...(tail ? { tail: true } : {}),
              ...(truncated ? { next: startOffset + selected.length } : {}),
            };
          };
          const actualFields = (r: any) => ({
            content: r.content,
            totalLines: r.totalLines,
            truncated: r.truncated,
            ...(r.tail ? { tail: true } : {}),
            ...(r.next !== undefined ? { next: r.next } : {}),
          });
          const cases: Array<[string, string, number?, number?]> = [
            ["empty", texts["empty.txt"]!, 1, 2_000],
            ["emptyLimit0", texts["empty.txt"]!, 1, 0],
            ["lf", texts["lf.txt"]!, 1, 2_000],
            ["lfSlice", texts["lf.txt"]!, 2, 1],
            ["lfOffset0", texts["lf.txt"]!, 0, 2],
            ["lfPastEof", texts["lf.txt"]!, 999, 2],
            ["lfNegative", texts["lf.txt"]!, -2, 2_000],
            ["limit0", texts["lf.txt"]!, 1, 0],
            ["trailing", texts["lf-trailing.txt"]!, 1, 2_000],
            ["crlf", texts["crlf.txt"]!, 1, 2_000],
            ["mixed", texts["mixed.txt"]!, 1, 2_000],
            ["loneCr", texts["lone-cr.txt"]!, 1, 2_000],
            ["windowMid", texts["many.txt"]!, 100, 10],
            ["windowNearEnd", texts["many.txt"]!, 295, 10],
            ["windowPastEof", texts["many.txt"]!, 9999, 5],
            ["windowNegative", texts["many.txt"]!, -7, 3],
            ["windowOffset0", texts["many.txt"]!, 0, 4],
          ];
          for (const [key, text, offset, limit] of cases) {
            expect(actualFields(result[key])).toEqual(expectedRead(text, offset, limit));
            expect(result[key].oversized).toBeUndefined();
            expect(typeof result[key].content).toBe("string");
            expect(result[key].totalLines).toBe(expectedRead(text, offset, limit).totalLines);
          }
          expect(result.lineNumbers.content).toBe("2: beta\n3: gamma");
          expect(result.lineNumbers.totalLines).toBe(4);
          expect(result.lineNumbers.truncated).toBe(true);
          expect(result.lineNumbers.next).toBe(4);
          expect(result.crlf.content).not.toContain("\r");
          expect(result.mixed.content).not.toContain("\r");
        },
        {
          prepare: (root) => {
            for (const [name, text] of Object.entries(texts)) fs.writeFileSync(path.join(root, name), text, "utf8");
          },
          env: { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "262144", OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536" },
        },
      );
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  workerTest(
    "preserves line numbers and line-scoped redaction on multiline assignments, CRLF, and PEM blocks",
    [
      "const out = {};",
      'out.kvEq = await tools.read({ path: "kv-eq.txt", lineNumbers: true });',
      'out.kvColon = await tools.read({ path: "kv-colon.txt", lineNumbers: true });',
      'out.crlf = await tools.read({ path: "crlf-secrets.txt", lineNumbers: true });',
      'out.pem = await tools.read({ path: "pem-block.txt", lineNumbers: true });',
      "return out;",
    ].join("\n"),
    ({ done }) => {
      const result = done.output.result;
      expect(result.kvEq.totalLines).toBe(4);
      expect(result.kvEq.content).toBe("1: const token =\n2:   getToken()\n3: after\n4: ");
      expect(result.kvColon.totalLines).toBe(4);
      expect(result.kvColon.content).toBe("1: password:\n2:   mysecret\n3: after\n4: ");
      expect(result.crlf.totalLines).toBe(8);
      expect(result.crlf.content).not.toContain("\r");
      expect(result.crlf.content).toBe(["1: head", "2: Authorization: [REDACTED]", "3: const token =", "4:   getToken()", "5: password:", "6:   mysecret", "7: tail", "8: "].join("\n"));
      expect(result.pem.totalLines).toBe(7);
      expect(result.pem.content).toBe(["1: before", "2: [REDACTED]", "3: [REDACTED]", "4: [REDACTED]", "5: [REDACTED]", "6: after", "7: "].join("\n"));
    },
    {
      prepare: (root) => {
        fs.writeFileSync(path.join(root, "kv-eq.txt"), "const token =\n  getToken()\nafter\n", "utf8");
        fs.writeFileSync(path.join(root, "kv-colon.txt"), "password:\n  mysecret\nafter\n", "utf8");
        fs.writeFileSync(path.join(root, "crlf-secrets.txt"), "head\r\nAuthorization: Bearer dummyvalue123456\r\nconst token =\r\n  getToken()\r\npassword:\r\n  mysecret\r\ntail\r\n", "utf8");
        fs.writeFileSync(path.join(root, "pem-block.txt"), "before\n-----BEGIN PRIVATE KEY-----\nline-one\nline-two\n-----END PRIVATE KEY-----\nafter\n", "utf8");
      },
      env: { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "262144", OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536" },
    },
  );
});

describe("multi-line secret redaction whole-string fast path", () => {
  const env = { OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: "262144", OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: "65536" };
  workerTest(
    "normalizes CRLF, redacts PEM blocks and inline secrets, and preserves line counts on whole-string and fallback paths",
    [
      "const out = {};",
      'out.mixed = await tools.read({ path: "multiline-mixed.txt", lineNumbers: true });',
      'out.fallback = await tools.read({ path: "multiline-fallback.txt", lineNumbers: true });',
      "return out;",
    ].join("\n"),
    ({ done }) => {
      const { mixed, fallback } = done.output.result;
      expect(mixed.totalLines).toBe(9);
      expect(mixed.truncated).toBe(false);
      expect(mixed.content).not.toContain("\r");
      expect(mixed.content.split("\n")).toHaveLength(9);
      expect(mixed.content).toBe(
        ["1: visible start", "2: Authorization: [REDACTED]", "3: key [REDACTED] end", "4: api_key=[REDACTED]", "5: [REDACTED]", "6: [REDACTED]", "7: [REDACTED]", "8: [REDACTED]", "9: visible end"].join("\n"),
      );
      for (const secret of ["inlinebearer123456", "sk-1234567890abcdef", "inlineapikey123456", "pemlineone", "pemlinetwo", "BEGIN RSA PRIVATE KEY", "END RSA PRIVATE KEY"]) {
        expect(mixed.content).not.toContain(secret);
        expect(fallback.content).not.toContain(secret);
      }
      expect(fallback.totalLines).toBe(4);
      expect(fallback.content).not.toContain("\r");
      expect(fallback.content.split("\n")).toHaveLength(4);
      expect(fallback.content).toBe("1: before\n2: const token =\n3:   getToken()\n4: after");
    },
    {
      prepare: (root) => {
        const mixedLines = [
          "visible start",
          "Authorization: Bearer inlinebearer123456",
          "key sk-1234567890abcdef end",
          "api_key=inlineapikey123456",
          "-----BEGIN RSA PRIVATE KEY-----",
          "pemlineone",
          "pemlinetwo",
          "-----END RSA PRIVATE KEY-----",
          "visible end",
        ];
        fs.writeFileSync(path.join(root, "multiline-mixed.txt"), mixedLines.join("\r\n"), "utf8");
        fs.writeFileSync(path.join(root, "multiline-fallback.txt"), "before\r\nconst token =\r\n  getToken()\r\nafter", "utf8");
      },
      env,
    },
  );

  workerTest(
    "returns clean text unchanged on the fast path and preserves line counts on newline-collapsing fallback",
    [
      'const clean = await tools.read({ path: "clean-fast-path.txt" });',
      'const fallback = await tools.read({ path: "collapse-fallback.txt" });',
      "return { clean, fallback };",
    ].join("\n"),
    ({ done }) => {
      const { clean: cleanResult, fallback } = done.output.result;
      expect(cleanResult.totalLines).toBe(4);
      expect(cleanResult.truncated).toBe(false);
      expect(cleanResult.content).toBe("plain line one\nplain line two\n| col A | col B |\n| ----- | ----- |");
      expect(fallback.totalLines).toBe(4);
      expect(fallback.truncated).toBe(false);
      expect(fallback.content.split("\n")).toHaveLength(4);
      expect(fallback.content).toBe("Bearer\nnext-line-value\napi_key=[REDACTED]\nvisible tail");
      expect(fallback.content).not.toContain("inline-secret");
    },
    {
      prepare: (root) => {
        fs.writeFileSync(path.join(root, "clean-fast-path.txt"), "plain line one\nplain line two\n| col A | col B |\n| ----- | ----- |", "utf8");
        fs.writeFileSync(path.join(root, "collapse-fallback.txt"), "Bearer\nnext-line-value\napi_key=inline-secret\nvisible tail", "utf8");
      },
      env,
    },
  );
});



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


describe("Code Mode v2 worker DX, fetch, search, and telemetry", () => {
  test("tools.glob sortBy mtime sorts across more than 1,000 matching files", async () => {
    await withHostDir("agy-cm2-glob-", async (root, call) => {
      const oldTime = new Date("2020-01-01T00:00:00Z"), newTime = new Date("2030-01-01T00:00:00Z");
      for (let i = 0; i < 1005; i += 1) {
        const file = path.join(root, "f" + String(i).padStart(4, "0") + ".txt");
        fs.writeFileSync(file, "x", "utf8");
        fs.utimesSync(file, oldTime, oldTime);
      }
      const newest = path.join(root, "zzz-newest.txt");
      fs.writeFileSync(newest, "newest", "utf8");
      fs.utimesSync(newest, newTime, newTime);
      const res = await call(`return await tools.glob({ pattern: "*.txt", sortBy: "mtime" });`);
      expect(res.isError).toBe(false);
      expect(res.payload.result.truncated).toBe(true);
      expect(res.payload.result.files).toHaveLength(1000);
      expect(res.payload.result.files[0]).toBe("zzz-newest.txt");
    });
  });

  test("tools.grep streams matches with context and maxMatchesPerFile and reports skippedFiles", async () => {
    await withHostDir("agy-cm2-grep-", async (root, call) => {
      fs.writeFileSync(path.join(root, "lines.txt"), "zero\nneedle one\nafter one\nmid\nneedle two\nafter two\nneedle three\n", "utf8");
      fs.writeFileSync(path.join(root, "binary.txt"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0, 1, 2]));
      fs.writeFileSync(path.join(root, "image.png"), "needle");
      fs.writeFileSync(path.join(root, "big.txt"), Buffer.alloc(2 * 1024 * 1024 + 16, 0x61));
      const res = await call(`return await tools.grep({ pattern: "needle", contextLines: 1, maxMatchesPerFile: 2 });`);
      expect(res.isError).toBe(false);
      const result = res.payload.result;
      expect(result.skippedFiles).toBe(3);
      expect(result.truncated).toBe(false);
      expect(result.matches).toEqual([
        { path: "lines.txt", line: 2, text: "needle one", before: ["zero"], after: ["after one"] },
        { path: "lines.txt", line: 5, text: "needle two", before: ["mid"], after: ["after two"] },
      ]);
    });
  });

  test("tools.grep supports multiline matching, filesOnly, and context", async () => {
    await withHostDir("agy-cm2-multi-", async (root, call) => {
      fs.writeFileSync(path.join(root, "multi.txt"), "begin\nfoo\nbar\nend\nfoo bar\n", "utf8");
      const res = await call(`return await tools.grep({ pattern: "foo\\\\s+bar", multiline: true, contextLines: 1, maxMatchesPerFile: 1 });`);
      expect(res.isError).toBe(false);
      expect(res.payload.result.matches).toEqual([
        { path: "multi.txt", line: 2, text: "foo\nbar", before: ["begin"], after: ["end"] },
      ]);
      expect(res.payload.result.skippedFiles).toBe(0);
      const filesOnly = await call(`return await tools.grep({ pattern: "foo\\\\s+bar", multiline: true, filesOnly: true });`);
      expect(filesOnly.isError).toBe(false);
      expect(filesOnly.payload.result.files).toEqual([{ path: "multi.txt", count: 2 }]);
      expect(filesOnly.payload.result.skippedFiles).toBe(0);
    });
  });

  test("fetch validates methods, body, headers, redirect mode, and blocks private addresses", async () => {
    const limits = { maxFileBytes: 1024, maxOutputBytes: 1024, maxToolCalls: 4, timeoutMs: 5_000 };
    const fetchError = async (url: unknown, init: unknown): Promise<Error | undefined> => {
      try {
        await fetchTool(url as any, init as any, limits as any);
        return undefined;
      } catch (error) {
        return error as Error;
      }
    };
    for (const [url, init, fragment] of [
      ["https://example.com", { method: "POST" }, "only supports GET and HEAD"],
      ["https://example.com", { method: "PUT" }, "only supports GET and HEAD"],
      ["https://example.com", { body: "payload" }, "does not support a request body"],
      ["https://example.com", "bad-init", "plain object"],
      [123, undefined, "non-empty string"],
    ] as Array<[unknown, unknown, string]>) {
      const error = await fetchError(url, init);
      expect(error).toBeInstanceOf(TypeError);
      expect(error?.name).toBe("TypeError");
      expect(error?.message).toContain(fragment);
    }
    for (const header of ["Host", "Authorization", "Proxy-Authorization", "Cookie", "Connection", "Content-Length", "Transfer-Encoding", "Upgrade", "TE"]) {
      const headerError = await fetchError("https://example.com", { headers: { [header]: "blocked" } });
      expect(headerError).toBeInstanceOf(TypeError);
      expect(headerError?.message).toBe(`fetch does not allow the "${header.toLowerCase()}" request header`);
      expect(headerError?.message).toContain(header.toLowerCase());
    }
    const headerValueError = await fetchError("https://example.com", { headers: { "X-Number": 5 } });
    expect(headerValueError).toBeInstanceOf(TypeError);
    const redirectError = await fetchError("https://example.com", { redirect: "sometimes" });
    expect(redirectError).toBeInstanceOf(TypeError);
    expect(redirectError?.message).toBe("fetch redirect must be 'follow', 'manual', or 'error'");
    const privateError = await fetchError("http://127.0.0.1:9/", undefined);
    expect(privateError?.message).toContain("blocked a private address");
    const localError = await fetchError("http://localhost:9/", undefined);
    expect(localError?.message).toContain("blocked a local or private host");
  });
});

describe("Bug 6 aborted sibling tool call tracking", () => {
  test("marks still-in-flight sibling host tool calls as aborted when Promise.all rejects", async () => {
    await withTempDir("agy-cm-bug6-worker-", async (root) => {
      let caught: unknown;
      let releaseSlow: (() => void) | undefined;
      const slowPromise = new Promise<string>((resolve) => {
        releaseSlow = () => resolve("done-late");
      });
      try {
        await runDirectScript(root, 'return await Promise.all([tools.srv.fail_now({}), tools.srv.slow_op({})]);', { mcpServerNames: ["srv"], maxToolCalls: 10 }, {
          search: async () => [],
          call: async (input: { tool: string }) => {
            if (input.tool === "fail_now") throw new Error("boom-first");
            return await slowPromise;
          },
        });
      } catch (err) {
        caught = err;
      } finally {
        releaseSlow?.();
      }
      expect(caught).toBeInstanceOf(DiagnosticError);
      const calls = (caught as DiagnosticError & { toolCalls: Array<{ tool: string; status: string }> }).toolCalls;
      expect(calls.find((c) => c.tool === "srv.fail_now")?.status).toBe("error");
      expect(calls.find((c) => c.tool === "srv.slow_op")?.status).toBe("aborted");
      expect(calls.some((c) => c.status === "running")).toBe(false);
    });
  });
});

describe("Code Mode multiline grep pre-check and bounded read windows", () => {
  test(
    "multiline grep handles non-matching files, matching files, filesOnly, zero-length patterns, and context",
    async () => {
      await withHostDir("agy-cm-perf-grep-", async (root, call) => {
        fs.writeFileSync(path.join(root, "no-match.txt"), "nothing here\nstill nothing\n", "utf8");
        fs.writeFileSync(path.join(root, "match-a.txt"), "begin\nfoo\nbar\nend\nfoo bar", "utf8");
        fs.writeFileSync(path.join(root, "match-b.txt"), "foo   bar\nother\n", "utf8");
        fs.writeFileSync(path.join(root, "zero.txt"), "aaa\nbbb\n", "utf8");
        const matchesRes = await call('return await tools.grep({ pattern: "foo\\\\s+bar", multiline: true, contextLines: 1 });');
        expect(matchesRes.isError).toBe(false);
        expect(matchesRes.payload.result.skippedFiles).toBe(0);
        const sortedMatches = [...matchesRes.payload.result.matches].sort(
          (a: any, b: any) => String(a.path).localeCompare(String(b.path)) || a.line - b.line,
        );
        expect(sortedMatches).toEqual([
          { path: "match-a.txt", line: 2, text: "foo\nbar", before: ["begin"], after: ["end"] },
          { path: "match-a.txt", line: 5, text: "foo bar", before: ["end"], after: [] },
          { path: "match-b.txt", line: 1, text: "foo   bar", before: [], after: ["other"] },
        ]);

        const filesOnlyRes = await call('return await tools.grep({ pattern: "foo\\\\s+bar", multiline: true, filesOnly: true });');
        expect(filesOnlyRes.isError).toBe(false);
        const sortedFiles = [...filesOnlyRes.payload.result.files].sort(
          (a: any, b: any) => String(a.path).localeCompare(String(b.path)),
        );
        expect(sortedFiles).toEqual([
          { path: "match-a.txt", count: 2 },
          { path: "match-b.txt", count: 1 },
        ]);
        expect(filesOnlyRes.payload.result.skippedFiles).toBe(0);

        const zeroFilesOnly = await call('return await tools.grep({ pattern: "^", path: "zero.txt", multiline: true, filesOnly: true });');
        expect(zeroFilesOnly.isError).toBe(false);
        expect(zeroFilesOnly.payload.result.files).toEqual([{ path: "zero.txt", count: 3 }]);

        const zeroMatches = await call('return await tools.grep({ pattern: "^", path: "zero.txt", multiline: true, contextLines: 1, maxMatchesPerFile: 2 });');
        expect(zeroMatches.isError).toBe(false);
        expect(zeroMatches.payload.result.matches).toEqual([
          { path: "zero.txt", line: 1, text: "aaa", before: [], after: ["bbb"] },
          { path: "zero.txt", line: 2, text: "bbb", before: ["aaa"], after: [""] },
        ]);
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "read window on multi-thousand-line file returns exact totalLines, content, truncated, and next for head, middle, and tail windows",
    async () => {
      await withHostDir("agy-cm-perf-read-", async (root, call) => {
        const totalLines = 5_000;
        const lines = Array.from({ length: totalLines }, (_v, i) => `line-${String(i + 1).padStart(4, "0")}`);
        fs.writeFileSync(path.join(root, "many-lines.txt"), lines.join("\n"), "utf8");
        const res = await call(`return {
            head: await tools.read({ path: "many-lines.txt", offset: 1, limit: 5 }),
            middle: await tools.read({ path: "many-lines.txt", offset: 2500, limit: 4 }),
            tail: await tools.read({ path: "many-lines.txt", offset: -3, limit: 3 }),
            tailExplicit: await tools.read({ path: "many-lines.txt", offset: 4998, limit: 10 }),
            pastEof: await tools.read({ path: "many-lines.txt", offset: 9999, limit: 2 }),
          };`);
          expect(res.isError).toBe(false);
          expect(res.payload.result).toEqual({
            head: {
              path: "many-lines.txt",
              content: lines.slice(0, 5).join("\n"),
              totalLines,
              truncated: true,
              next: 6,
            },
            middle: {
              path: "many-lines.txt",
              content: lines.slice(2499, 2503).join("\n"),
              totalLines,
              truncated: true,
              next: 2504,
            },
            tail: {
              path: "many-lines.txt",
              content: lines.slice(-3).join("\n"),
              totalLines,
              truncated: false,
              tail: true,
            },
            tailExplicit: {
              path: "many-lines.txt",
              content: lines.slice(4997).join("\n"),
              totalLines,
              truncated: false,
            },
            pastEof: {
              path: "many-lines.txt",
              content: lines.slice(-2).join("\n"),
              totalLines,
              truncated: false,
              tail: true,
            },
          });
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );
});

describe("external path permissions (OpenCode V2)", () => {
  const toPosix = (p: string) => p.replaceAll("\\", "/");
  const realpathCanonicalSync = (p: string): string =>
    typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(p) : fs.realpathSync(p);
  async function withPermissionCodeModeHost<T>(root: string, permissionAssert: ((req: any) => Promise<void> | void) | undefined, fn: (call: (code: string) => Promise<{ readonly isError: boolean; readonly payload: any; readonly text: string }>) => Promise<T>): Promise<T> {
  return withCodeModeHostSession(root, "sess-ext-perm", permissionAssert, fn);
}

  test(
    "in-workspace read, glob, and grep bypass permission checks and return workspace-relative paths",
    async () => {
      await withTempDir("agy-ext-ws-", async (root) => {
        fs.mkdirSync(path.join(root, "sub"), { recursive: true });
        fs.writeFileSync(path.join(root, "sub", "hello.txt"), "workspace needle\nline two\n", "utf8");
        const permissionCalls: any[] = [];
        await withPermissionCodeModeHost(
          root,
          (req) => { permissionCalls.push(req); },
          async (call) => {
            const res = await call(
              [
                "return {",
                '  readFile: await tools.read({ path: "sub/hello.txt" }),',
                '  readDir: await tools.read({ path: "sub" }),',
                '  glob: await tools.glob({ pattern: "**/*.txt" }),',
                '  grep: await tools.grep({ pattern: "workspace needle" }),',
                "};",
              ].join("\n"),
            );
            expect(res.isError).toBe(false);
            expect(permissionCalls).toHaveLength(0);
            expect(res.payload.result.readFile.path).toBe("sub/hello.txt");
            expect(res.payload.result.readFile.content).toBe("workspace needle\nline two\n");
            expect(res.payload.result.readDir.path).toBe("sub");
            expect(res.payload.result.readDir.entries).toEqual(["hello.txt"]);
            expect(res.payload.result.glob.files).toEqual(["sub/hello.txt"]);
            expect(res.payload.result.grep.matches.map((m: any) => m.path)).toEqual(["sub/hello.txt"]);
          },
        );
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "allowed external read, glob, and grep canonicalize paths, dedupe external_directory per run, and isolate across runs",
    async () => {
      const opencodeTempParent = path.join(os.tmpdir(), "opencode");
      fs.mkdirSync(opencodeTempParent, { recursive: true });
      const extDir = fs.mkdtempSync(path.join(opencodeTempParent, "cm-ext-test-"));
      try {
        await withTempDir("agy-ext-allow-", async (root) => {
          fs.mkdirSync(path.join(extDir, "nested"), { recursive: true });
          const f1 = path.join(extDir, "alpha.txt");
          const f2 = path.join(extDir, "delta.txt");
          const f3 = path.join(extDir, "gamma.txt");
          const nestedFile = path.join(extDir, "nested", "beta.txt");
          fs.writeFileSync(f1, "alpha needle\nsecond line\n", "utf8");
          fs.writeFileSync(f2, "delta body\n", "utf8");
          fs.writeFileSync(f3, "gamma body\n", "utf8");
          fs.writeFileSync(nestedFile, "beta needle\nthird line\n", "utf8");
          const canonicalExt = realpathCanonicalSync(extDir);
          const canonicalExtPosix = toPosix(canonicalExt);
          const expectedDirResource = `${canonicalExtPosix}/*`;
          const canonicalF1Posix = toPosix(realpathCanonicalSync(f1));
          const canonicalF2Posix = toPosix(realpathCanonicalSync(f2));
          const canonicalF3Posix = toPosix(realpathCanonicalSync(f3));
          const canonicalNestedPosix = toPosix(realpathCanonicalSync(nestedFile));

          const permissionCalls: any[] = [];
          let denyAll = false;
          await withPermissionCodeModeHost(
            root,
            async (req) => {
              permissionCalls.push(req);
              if (denyAll) throw new Error("Permission denied by test policy");
            },
            async (call) => {
              const extDirJson = JSON.stringify(extDir);
              const res = await call(
                [
                  `const extDir = ${extDirJson};`,
                  'const g = await tools.glob({ path: extDir, pattern: "**/*.txt" });',
                  'const grStd = await tools.grep({ path: extDir, pattern: "needle" });',
                  'const grFiles = await tools.grep({ path: extDir, pattern: "needle", filesOnly: true });',
                  'const grMulti = await tools.grep({ path: extDir, pattern: "alpha needle\\nsecond", multiline: true });',
                  'const dirListing = await tools.read({ path: extDir });',
                  'const chainedRead = await tools.read({ path: g.files[0] });',
                  'const grepChainedRead = await tools.read({ path: grFiles.files[0].path });',
                  "return { g, grStd, grFiles, grMulti, dirListing, chainedRead, grepChainedRead };",
                ].join("\n"),
              );
              expect(res.isError).toBe(false);
              const out = res.payload.result;
              expect(out.g.files).toEqual([canonicalF1Posix, canonicalF2Posix, canonicalF3Posix, canonicalNestedPosix].sort());
              for (const p of out.g.files as string[]) {
                expect(p.startsWith("../")).toBe(false);
                expect(p.startsWith(canonicalExtPosix)).toBe(true);
                expect(p.endsWith(".txt")).toBe(true);
              }
              expect(out.grStd.matches.map((m: any) => m.path).sort()).toEqual([canonicalF1Posix, canonicalNestedPosix].sort());
              expect(out.grFiles.files.map((f: any) => f.path).sort()).toEqual([canonicalF1Posix, canonicalNestedPosix].sort());
              expect(out.grMulti.matches.map((m: any) => m.path)).toEqual([canonicalF1Posix]);
              expect(out.dirListing.path).toBe(canonicalExtPosix);
              expect(out.dirListing.entries).toEqual(["alpha.txt", "delta.txt", "gamma.txt", "nested"]);
              expect(out.chainedRead.path).toBe(canonicalF1Posix);
              expect(out.chainedRead.content).toBe("alpha needle\nsecond line\n");
              expect(out.grepChainedRead.path).toBe(canonicalF1Posix);

              for (const req of permissionCalls) {
                expect(req.save).toBeUndefined();
                expect(Array.isArray(req.resources)).toBe(true);
              }
              const extCalls = permissionCalls.filter((c) => c.action === "external_directory");
              expect(extCalls.length).toBeGreaterThanOrEqual(1);
              expect(extCalls.every((c) => JSON.stringify(c.resources) === JSON.stringify([expectedDirResource]))).toBe(true);
              expect(permissionCalls.some((c) => c.action === "glob" && JSON.stringify(c.resources) === JSON.stringify(["**/*.txt"]))).toBe(true);
              expect(permissionCalls.some((c) => c.action === "grep" && JSON.stringify(c.resources) === JSON.stringify(["needle"]))).toBe(true);
              expect(permissionCalls.some((c) => c.action === "grep" && JSON.stringify(c.resources) === JSON.stringify(["alpha needle\nsecond"]))).toBe(true);
              expect(permissionCalls.some((c) => c.action === "read" && JSON.stringify(c.resources) === JSON.stringify([canonicalExtPosix]))).toBe(true);
              expect(permissionCalls.some((c) => c.action === "read" && JSON.stringify(c.resources) === JSON.stringify([canonicalF1Posix]))).toBe(true);

              permissionCalls.length = 0;
              const dedupeRes = await call(
                [
                  `const files = ${JSON.stringify([f1, f2, f3])};`,
                  "const results = await Promise.all(files.map((p) => tools.read({ path: p })));",
                  "return results.map((r) => r.path);",
                ].join("\n"),
              );
              expect(dedupeRes.isError).toBe(false);
              expect(dedupeRes.payload.result).toEqual([canonicalF1Posix, canonicalF2Posix, canonicalF3Posix]);
              const extDedupeCalls = permissionCalls.filter((c) => c.action === "external_directory");
              const readDedupeCalls = permissionCalls.filter((c) => c.action === "read");
              expect(extDedupeCalls).toHaveLength(1);
              expect(extDedupeCalls[0].resources).toEqual([expectedDirResource]);
              expect(readDedupeCalls.map((c) => c.resources[0]).sort()).toEqual([canonicalF1Posix, canonicalF2Posix, canonicalF3Posix].sort());

              permissionCalls.length = 0;
              denyAll = true;
              const deniedRes = await call(`return await tools.read({ path: ${JSON.stringify(f1)} });`);
              expect(deniedRes.isError).toBe(true);
              expect(deniedRes.text).toContain("Permission denied by test policy");
              expect(permissionCalls.length).toBeGreaterThanOrEqual(1);
            },
          );
        });
      } finally {
        fs.rmSync(extDir, { recursive: true, force: true });
      }
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "denied external paths fail closed without leaking directory suggestions",
    async () => {
      await withTempDirs(["agy-ext-deny-ws-", "agy-ext-deny-dir-"], async ([root, extDir]) => {
          const existingFile = path.join(extDir!, "existing-secret-name.txt");
          const missingFile = path.join(extDir, "missing-name.txt");
          fs.writeFileSync(existingFile, "payload\n", "utf8");

          let denyAction: string | undefined = "external_directory";
          await withPermissionCodeModeHost(
            root,
            async (req) => {
              if (denyAction && req.action === denyAction) {
                throw new Error(`Denied ${req.action}`);
              }
            },
            async (call) => {
              const extDirJson = JSON.stringify(extDir);
              const existingJson = JSON.stringify(existingFile);
              const missingJson = JSON.stringify(missingFile);

              denyAction = "external_directory";
              const extDenied = await call(
                [
                  "const run = async (fn) => { try { await fn(); return 'ok'; } catch (e) { return String(e && e.message || e); } };",
                  "return {",
                  `  read: await run(() => tools.read({ path: ${existingJson} })),`,
                  `  glob: await run(() => tools.glob({ path: ${extDirJson}, pattern: '*.txt' })),`,
                  `  grep: await run(() => tools.grep({ path: ${extDirJson}, pattern: 'payload' })),`,
                  `  missing: await run(() => tools.read({ path: ${missingJson} })),`,
                  "};",
                ].join("\n"),
              );
              expect(extDenied.isError).toBe(false);
              expect(extDenied.payload.result.read).toContain("Denied external_directory");
              expect(extDenied.payload.result.glob).toContain("Denied external_directory");
              expect(extDenied.payload.result.grep).toContain("Denied external_directory");
              expect(extDenied.payload.result.missing).toContain("Denied external_directory");
              expect(extDenied.payload.result.missing).not.toContain("existing-secret-name.txt");

              for (const action of ["read", "glob", "grep"] as const) {
                denyAction = action;
                const expr = action === "read"
                  ? `tools.read({ path: ${existingJson} })`
                  : action === "glob"
                    ? `tools.glob({ path: ${extDirJson}, pattern: '*.txt' })`
                    : `tools.grep({ path: ${extDirJson}, pattern: 'payload' })`;
                const res = await call(`return await ${expr};`);
                expect(res.isError).toBe(true);
                expect(res.text).toContain(`Denied ${action}`);
              }
            },
          );

          await withPermissionCodeModeHost(root, undefined, async (call) => {
            const res = await call(`return await tools.read({ path: ${JSON.stringify(existingFile)} });`);
            expect(res.isError).toBe(true);
            expect(res.text).toContain("outside the workspace");
          });
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "symlinks and junctions escaping an approved external directory are skipped in walks and re-validated when targeted",
    async () => {
      await withTempDirs(["agy-ext-sym-ws-", "agy-ext-sym-approved-", "agy-ext-sym-denied-"], async ([root, approvedDir, deniedDir]) => {
            fs.writeFileSync(path.join(approvedDir!, "keep.txt"), "safe needle\n", "utf8");
            const deniedSecret = path.join(deniedDir, "secret.txt");
            fs.writeFileSync(deniedSecret, "secret needle\n", "utf8");
            const canonicalApproved = realpathCanonicalSync(approvedDir!);
            const canonicalDenied = realpathCanonicalSync(deniedDir!);
            const canonicalApprovedPosix = toPosix(canonicalApproved);
            const canonicalDeniedPosix = toPosix(canonicalDenied);

            const dirLink = path.join(approvedDir, "escape-dir");
            const fileLink = path.join(approvedDir, "escape-file.txt");
            const wsLink = path.join(root, "ws-to-denied");
            let dirLinkCreated = false;
            let fileLinkCreated = false;
            let wsLinkCreated = false;
            try { fs.symlinkSync(deniedDir, dirLink, "junction"); dirLinkCreated = true; } catch {}
            try { fs.symlinkSync(deniedSecret, fileLink); fileLinkCreated = true; } catch {}
            try { fs.symlinkSync(deniedDir, wsLink, "junction"); wsLinkCreated = true; } catch {}

            try {
              const permissionCalls: any[] = [];
              let allowDeniedDir = false;
              await withPermissionCodeModeHost(
                root,
                async (req) => {
                  permissionCalls.push(req);
                  if (
                    req.action === "external_directory" &&
                    !allowDeniedDir &&
                    req.resources.some((r: string) => r === `${canonicalDeniedPosix}/*`)
                  ) {
                    throw new Error("Denied escaping directory");
                  }
                },
                async (call) => {
                  const walkRes = await call(
                    [
                      `const dir = ${JSON.stringify(approvedDir)};`,
                      "return {",
                      '  glob: await tools.glob({ path: dir, pattern: "**/*" }),',
                      '  grep: await tools.grep({ path: dir, pattern: "needle" }),',
                      '  list: await tools.read({ path: dir }),',
                      "};",
                    ].join("\n"),
                  );
                  expect(walkRes.isError).toBe(false);
                  expect(walkRes.payload.result.glob.files).toEqual([toPosix(path.join(canonicalApproved, "keep.txt"))]);
                  expect(walkRes.payload.result.grep.matches.map((m: any) => m.path)).toEqual([toPosix(path.join(canonicalApproved, "keep.txt"))]);
                  expect(walkRes.payload.result.list.entries).toEqual(["keep.txt"]);

                  expect(dirLinkCreated).toBe(true);
                  permissionCalls.length = 0;
                  const dirEscape = await call(
                    [
                      `const link = ${JSON.stringify(dirLink)};`,
                      "const run = async (fn) => { try { await fn(); return 'ok'; } catch (e) { return String(e && e.message || e); } };",
                      "return {",
                      "  read: await run(() => tools.read({ path: link })),",
                      '  glob: await run(() => tools.glob({ path: link, pattern: "*.txt" })),',
                      '  grep: await run(() => tools.grep({ path: link, pattern: "needle" })),',
                      "};",
                    ].join("\n"),
                  );
                  expect(dirEscape.isError).toBe(false);
                  expect(dirEscape.payload.result.read).toContain("Denied escaping directory");
                  expect(dirEscape.payload.result.glob).toContain("Denied escaping directory");
                  expect(dirEscape.payload.result.grep).toContain("Denied escaping directory");
                  expect(permissionCalls.some((c) => c.action === "external_directory" && c.resources[0] === `${canonicalDeniedPosix}/*`)).toBe(true);

                  if (fileLinkCreated) {
                    permissionCalls.length = 0;
                    const fileEscape = await call(`return await tools.read({ path: ${JSON.stringify(fileLink)} });`);
                    expect(fileEscape.isError).toBe(true);
                    expect(fileEscape.text).toContain("Denied escaping directory");
                    expect(permissionCalls.some((c) => c.action === "external_directory" && c.resources[0] === `${canonicalDeniedPosix}/*`)).toBe(true);
                  }

                  expect(wsLinkCreated).toBe(true);
                  allowDeniedDir = false;
                  const wsDenied = await call('return await tools.glob({ path: "ws-to-denied", pattern: "*.txt" });');
                  expect(wsDenied.isError).toBe(true);
                  expect(wsDenied.text).toContain("Denied escaping directory");

                  allowDeniedDir = true;
                  const wsAllowed = await call('return await tools.glob({ path: "ws-to-denied", pattern: "*.txt" });');
                  expect(wsAllowed.isError).toBe(false);
                  expect(wsAllowed.payload.result.files).toEqual([toPosix(path.join(canonicalDenied, "secret.txt"))]);
                },
              );

              await expect(runDirectScript(root, `return await tools.glob({ path: ${JSON.stringify(dirLink)}, pattern: "*.txt" });`, { maxToolCalls: 10 }, {
                search: async () => [],
                call: async () => ({}),
                checkExternalPath: async () => ({ boundary: approvedDir }),
              })).rejects.toThrow("outside the approved directory");
              expect(canonicalApprovedPosix).not.toBe(canonicalDeniedPosix);
            } finally {
              removeLink(dirLink);
              removeLink(fileLink);
              removeLink(wsLink);
            }
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "TOCTOU directory-junction swap escaping approved external directory is rejected after approval",
    async () => {
      const symlinkType = process.platform === "win32" ? "junction" : "dir";
      await withTempDirs(["agy-ext-toctou-ws-", "agy-ext-toctou-a-", "agy-ext-toctou-sec-"], async ([root, extA, extSecret]) => {
        const swapDir = path.join(extA!, "swap");
        const swapFile = path.join(swapDir, "data.txt");
        fs.writeFileSync(path.join(extSecret!, "data.txt"), "SECRET_PAYLOAD\n", "utf8");
        const resetSwapDir = () => {
          try {
            if (fs.lstatSync(swapDir).isSymbolicLink()) removeLink(swapDir);
            else fs.rmSync(swapDir, { recursive: true, force: true });
          } catch {}
          fs.mkdirSync(swapDir, { recursive: true });
          fs.writeFileSync(swapFile, "benign payload\n", "utf8");
        };
        const cases = [
          `return await tools.read({ path: ${JSON.stringify(swapFile)} });`,
          `return await tools.read({ path: ${JSON.stringify(swapDir)} });`,
          `return await tools.glob({ path: ${JSON.stringify(swapFile)}, pattern: "*" });`,
          `return await tools.grep({ path: ${JSON.stringify(swapFile)}, pattern: "SECRET_PAYLOAD" });`,
        ];
        try {
          for (const code of cases) {
            resetSwapDir();
            const caught = await runSwapCase(root!, swapDir, extA!, code, extSecret!, symlinkType);
            expect(caught).toBeDefined();
            const message = String(caught);
            expect(message).toContain("outside the approved directory");
            expect(message).not.toContain("SECRET_PAYLOAD");
          }
        } finally {
          removeLink(swapDir);
        }
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "TOCTOU directory-junction swap targeting sensitive directories is rejected after approval",
    async () => {
      const symlinkType = process.platform === "win32" ? "junction" : "dir";
      await withTempDirs(["agy-ext-toctou-sens-ws-", "agy-ext-toctou-sens-a-", "agy-ext-toctou-sens-sec-"], async ([root, extA, extSecret]) => {
        const swapDir = path.join(extA!, "swap");
        const swapFile = path.join(swapDir, "data.txt");
        const sshDir = path.join(extA!, ".ssh");
        const awsDir = path.join(extSecret!, ".aws");
        fs.mkdirSync(sshDir, { recursive: true });
        fs.mkdirSync(awsDir, { recursive: true });
        fs.writeFileSync(path.join(sshDir, "data.txt"), "SSH_SECRET_PAYLOAD\n", "utf8");
        fs.writeFileSync(path.join(awsDir, "data.txt"), "AWS_SECRET_PAYLOAD\n", "utf8");
        const resetSwapDir = () => {
          try {
            if (fs.lstatSync(swapDir).isSymbolicLink()) removeLink(swapDir);
            else fs.rmSync(swapDir, { recursive: true, force: true });
          } catch {}
          fs.mkdirSync(swapDir, { recursive: true });
          fs.writeFileSync(swapFile, "benign payload\n", "utf8");
        };
        const targets = [
          { dir: sshDir, secret: "SSH_SECRET_PAYLOAD", expectedRe: /Refusing to read a sensitive file/ },
          { dir: awsDir, secret: "AWS_SECRET_PAYLOAD", expectedRe: /outside the approved directory|Refusing to read a sensitive file/ },
        ];
        try {
          for (const target of targets) {
            for (const code of [
              `return await tools.read({ path: ${JSON.stringify(swapFile)} });`,
              `return await tools.grep({ path: ${JSON.stringify(swapFile)}, pattern: ${JSON.stringify(target.secret)} });`,
            ]) {
              resetSwapDir();
              const caught = await runSwapCase(root!, swapDir, extA!, code, target.dir, symlinkType);
              expect(caught).toBeDefined();
              const message = String(caught);
              expect(message).toMatch(target.expectedRe);
              expect(message).not.toContain(target.secret);
            }
          }
        } finally {
          removeLink(swapDir);
        }
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "non-canonical junction approved.boundary resolves canonically for safe targets and rejects sensitive targets",
    async () => {
      const symlinkType = process.platform === "win32" ? "junction" : "dir";
      await withTempDirs(["agy-ext-jboundary-ws-", "agy-ext-jboundary-a-", "agy-ext-jboundary-links-"], async ([root, extA, linksDir]) => {
            const safeFile = path.join(extA!, "safe.txt");
            const sshDir = path.join(extA!, ".ssh");
            fs.writeFileSync(safeFile, "safe boundary content\n", "utf8");
            fs.mkdirSync(sshDir, { recursive: true });
            const safeBoundaryLink = path.join(linksDir!, "approved-link");
            const sensitiveBoundaryLink = path.join(linksDir!, "sensitive-link");
            fs.symlinkSync(extA!, safeBoundaryLink, symlinkType);
            fs.symlinkSync(sshDir, sensitiveBoundaryLink, symlinkType);
            try {
              const readCode = `return await tools.read({ path: ${JSON.stringify(safeFile)} });`;
              const allowed = await runDirectScript(root, readCode, { maxToolCalls: 10 }, {
                search: async () => [],
                call: async () => ({}),
                checkExternalPath: async () => ({ boundary: safeBoundaryLink }),
              });
              expect(allowed.output.result.content).toBe("safe boundary content\n");
              expect(allowed.output.result.path).toBe(toPosix(realpathCanonicalSync(safeFile)));

              await expect(runDirectScript(root, readCode, { maxToolCalls: 10 }, {
                search: async () => [],
                call: async () => ({}),
                checkExternalPath: async () => ({ boundary: sensitiveBoundaryLink }),
              })).rejects.toThrow("Refusing to read a sensitive file");
            } finally {
              removeLink(safeBoundaryLink);
              removeLink(sensitiveBoundaryLink);
            }
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "sensitive files inside an allowed external directory are blocked before permission.assert and omitted from listings",
    async () => {
      await withTempDirs(["agy-ext-sens-ws-", "agy-ext-sens-dir-"], async ([root, extDir]) => {
          fs.mkdirSync(path.join(extDir!, ".git"), { recursive: true });
          fs.mkdirSync(path.join(extDir!, "credentials"), { recursive: true });
          const envFile = path.join(extDir!, ".env");
          const gitConfig = path.join(extDir!, ".git", "config");
          const rsaKey = path.join(extDir!, "id_rsa");
          const credFile = path.join(extDir!, "credentials", "secret.txt");
          const safeFile = path.join(extDir!, "safe.txt");
          const adsPath = `${safeFile}:ads`;
          fs.writeFileSync(envFile, "API_KEY=sensitive\n", "utf8");
          fs.writeFileSync(gitConfig, "[core]\n", "utf8");
          fs.writeFileSync(rsaKey, "private key placeholder\n", "utf8");
          fs.writeFileSync(credFile, "cred needle\n", "utf8");
          fs.writeFileSync(safeFile, "safe needle\n", "utf8");
          const canonicalSafePosix = toPosix(realpathCanonicalSync(safeFile));

          const permissionCalls: any[] = [];
          await withPermissionCodeModeHost(
            root,
            async (req) => { permissionCalls.push(req); },
            async (call) => {
              const targets = [envFile, gitConfig, rsaKey, credFile, adsPath];
              const blockedRes = await call(
                `const targets = ${JSON.stringify(targets)};
const run = async (fn) => { try { await fn(); return 'ok'; } catch (e) { return String(e && e.message || e); } };
const out = [];
for (const target of targets) {
  out.push({ target, read: await run(() => tools.read({ path: target })), glob: await run(() => tools.glob({ path: target, pattern: "*" })), grep: await run(() => tools.grep({ path: target, pattern: "needle" })) });
}
return out;`,
              );
              expect(blockedRes.isError).toBe(false);
              expect(permissionCalls).toHaveLength(0);
              for (const row of blockedRes.payload.result as Array<{ target: string; read: string; glob: string; grep: string }>) {
                const expectedSubstr = row.target.endsWith(":ads")
                  ? "colon or Alternate Data Stream"
                  : "Refusing to read a sensitive file";
                expect(row.read).toContain(expectedSubstr);
                expect(row.glob).toContain(expectedSubstr);
                expect(row.grep).toContain(expectedSubstr);
              }

              const listRes = await call(
                `const dir = ${JSON.stringify(extDir)};
return { glob: await tools.glob({ path: dir, pattern: "**/*" }), grep: await tools.grep({ path: dir, pattern: "needle|API_KEY|core|private" }), list: await tools.read({ path: dir }) };`,
              );
              expect(listRes.isError).toBe(false);
              expect(listRes.payload.result.glob.files).toEqual([canonicalSafePosix]);
              expect(listRes.payload.result.grep.matches.map((m: any) => m.path)).toEqual([canonicalSafePosix]);
              expect(listRes.payload.result.list.entries).toEqual(["safe.txt"]);
            },
          );
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );
});

describe("Code Mode worker hot-path optimizations", () => {
  test(
    "cold immediate run skips the idle dummy warmup script",
    async () => {
      await withTempDir("cm-skip-warm-", async (ws) => {
        const nodeBin = resolveCodeModeRuntimeDiagnostic().path ?? process.execPath;
        const child = spawn(nodeBin, [WORKER_PATH], {
          cwd: os.tmpdir(),
          windowsHide: true,
          shell: false,
          env: { ...process.env, OPENCODE_AGY_CLIENT_WORKSPACE_ROOT: ws },
          stdio: ["pipe", "pipe", "pipe"],
        }) as ChildProcessWithoutNullStreams;
        try {
          const searchQueries: string[] = [];
          const done = await new Promise<any>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("worker timed out")), WORKER_TEST_TIMEOUT_MS);
            const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
            rl.on("line", (line) => {
              let msg: any;
              try { msg = JSON.parse(line); } catch { return; }
              if (msg.type === "mcp_search") {
                searchQueries.push(String(msg.query ?? ""));
                child.stdin.write(JSON.stringify({ type: "mcp_response", id: msg.id, ok: true, value: [] }) + "\n");
              } else if (msg.type === "done") {
                clearTimeout(timer);
                resolve(msg);
              }
            });
            child.on("error", (err) => { clearTimeout(timer); reject(err); });
            child.stdin.write(JSON.stringify({ type: "run", code: "await search({ query: 'ping' }); return 'ok';", keepAlive: false }) + "\n");
          });
          expect(done.ok).toBe(true);
          expect(done.output?.result).toBe("ok");
          expect(searchQueries).toEqual(["ping"]);
        } finally {
          try { child.kill(); } catch {}
        }
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "stripErasableTypeScript fast path handles plain JS and strips TypeScript syntax identically",
    async () => {
      await withTempDir("cm-ts-fast-", async (ws) => {
        const bridge = { search: async () => [], call: async () => null };
        expect((await runDirectScript(ws, "const a = 2; const b = 3; return a + b;", {}, bridge)).output.result).toBe(5);
        expect((await runDirectScript(ws, "const v = 42; return typeof v;", {}, bridge)).output.result).toBe("number");
        const tsCode = [
          "interface Item { n: number }",
          "type Out = { sum: number; kind: string };",
          "const item: Item = { n: 7 };",
          "const out = { sum: (item.n as number) + 1, kind: 'ok' } satisfies Out;",
          "return out;",
        ].join("\n");
        expect((await runDirectScript(ws, tsCode, {}, bridge)).output.result).toEqual({ sum: 8, kind: "ok" });
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  test(
    "readTool windowed raw-range slicing preserves CRLF lines, line numbers, and multiline secret redaction",
    async () => {
      await withTempDir("cm-read-win-", async (ws) => {
        const lines = Array.from({ length: 220 }, (_, i) => `line-${i + 1}`);
        lines[99] = "token=" + "topsecretvalue123";
        lines[101] = "-----BEGIN PRIVATE KEY-----";
        lines[102] = "MIIEsecretBody";
        lines[103] = "-----END PRIVATE KEY-----";
        lines[104] = "after-pem";
        fs.writeFileSync(path.join(ws, "big.txt"), lines.join("\r\n"), "utf8");
        const data = (await runDirectScript(ws, 'return await tools.read({ path: "big.txt", offset: 99, limit: 8, lineNumbers: true });')).output.result;
        expect(data.totalLines).toBe(220);
        expect(data.truncated).toBe(true);
        expect(data.next).toBe(107);
        const contentLines = String(data.content).split("\n");
        expect(contentLines).toEqual([
          "99: line-99", "100: token=[REDACTED]", "101: line-101", "102: [REDACTED]", "103: [REDACTED]", "104: [REDACTED]", "105: after-pem", "106: line-106",
        ]);
        expect(String(data.content)).not.toContain("topsecretvalue123");
        expect(String(data.content)).not.toContain("MIIEsecretBody");
        expect(String(data.content)).not.toContain("\r");

        const eofData = (await runDirectScript(ws, 'return await tools.read({ path: "big.txt", offset: 215, limit: 10, lineNumbers: true });')).output.result;
        expect(eofData.totalLines).toBe(220);
        expect(eofData.truncated).toBe(false);
        expect(String(eofData.content)).toBe(
          ["215: line-215", "216: line-216", "217: line-217", "218: line-218", "219: line-219", "220: line-220"].join("\n"),
        );
        expect(String(eofData.content)).not.toContain("\r");

        fs.writeFileSync(path.join(ws, "small.txt"), "alpha\r\nbeta\r\ngamma\r\n", "utf8");
        const smallData = (await runDirectScript(ws, 'return await tools.read({ path: "small.txt", lineNumbers: true });')).output.result;
        expect(smallData.totalLines).toBe(4);
        expect(smallData.truncated).toBe(false);
        expect(String(smallData.content)).toBe(["1: alpha", "2: beta", "3: gamma", "4: "].join("\n"));
        expect(String(smallData.content)).not.toContain("\r");
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );
});

describe("code-mode-mcp Round 1 regressions", () => {
  test("streaming grep scans >64 KB files in one pass with CRLF, context, and NUL handling", async () => {
    await withTempDir("code-mode-grep-stream-", async (ws) => {
      const lines: string[] = [];
      for (let i = 1; i <= 700; i += 1) lines.push(`L${i}-` + "x".repeat(205));
      lines[299] = "L300-needle-first";
      lines[649] = "L650-needle-mid-é中";
      const text = lines.join("\r\n");
      expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(64 * 1024);
      fs.writeFileSync(path.join(ws, "big.log"), text, "utf8");
      const binary = Buffer.alloc(80 * 1024, 0x61);
      binary[5_000] = 0;
      binary.write("needle-first", 70_000);
      fs.writeFileSync(path.join(ws, "nul.log"), binary);
      const res = await runDirectScript(ws, 'return await tools.grep({ pattern: "needle-(?:first|mid)", include: "*.log", contextLines: 2, limit: 20 });', { timeoutMs: 10_000, maxFileBytes: 4 * 1024 * 1024, mcpServerNames: [] });
      const result = res.output.result;
      expect(result.skippedFiles).toBe(1);
      expect(result.truncated).toBe(false);
      expect(result.matches.length).toBe(2);
      expect(result.matches[0]).toMatchObject({ path: "big.log", line: 300, text: "L300-needle-first" });
      expect(result.matches[0].before).toEqual([lines[297], lines[298]]);
      expect(result.matches[0].after).toEqual([lines[300], lines[301]]);
      expect(result.matches[1]).toMatchObject({ path: "big.log", line: 650, text: "L650-needle-mid-é中" });
      expect(result.matches[1].after).toEqual([lines[650], lines[651]]);
    });
  });

  test("requestPinnedTarget reuses keep-alive connections to the pinned address", async () => {
    const sockets: any[] = [];
    const seenUrls: string[] = [];
    const server = http.createServer((req, res) => {
      seenUrls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("reuse-ok");
    });
    server.on("connection", (socket) => { sockets.push(socket); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP server address");
      const target = { url: new URL(`http://reuse.test:${address.port}/first`), hostname: "reuse.test", address: "127.0.0.1", family: 4 as const };
      const r1 = await requestPinnedTarget(target, { "User-Agent": "reuse-test" }, new AbortController().signal);
      for await (const _chunk of r1) { /* drain body */ }
      const r2 = await requestPinnedTarget({ ...target, url: new URL(`http://reuse.test:${address.port}/second`) }, { "User-Agent": "reuse-test" }, new AbortController().signal);
      for await (const _chunk of r2) { /* drain body */ }
      expect(seenUrls).toEqual(["/first", "/second"]);
      expect(sockets.length).toBe(1);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("fetchTool strips custom headers on cross-origin redirects while keeping safe standard headers", async () => {
    const seen: Record<string, Record<string, any>> = {};
    await withFetchServer(
      (req, res) => {
        const url = req.url ?? "/";
        seen[url] = req.headers;
        if (url === "/start") { res.writeHead(302, { Location: "http://origin-b.test/dest" }); res.end(); return; }
        if (url === "/start-same") { res.writeHead(302, { Location: "http://origin-a.test/dest-same" }); res.end(); return; }
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("done");
      },
      async () => {
        const limits = { maxFileBytes: 4096, maxOutputBytes: 4096, maxToolCalls: 10, timeoutMs: 5_000 };
        const headers = { "X-Custom-Auth": "secret-token-value", "Accept": "application/json", "User-Agent": "custom-agent", "Cache-Control": "no-cache", "Accept-Language": "en-US" };
        const cross = await fetchTool("http://origin-a.test/start", { headers }, limits);
        expect(cross.redirected).toBe(true);
        expect(cross.url).toBe("http://origin-b.test/dest");
        expect(seen["/start"]["x-custom-auth"]).toBe("secret-token-value");
        expect(seen["/dest"]["x-custom-auth"]).toBeUndefined();
        expect(seen["/dest"]["accept"]).toBe("application/json");
        expect(seen["/dest"]["user-agent"]).toBe("custom-agent");
        expect(seen["/dest"]["cache-control"]).toBe("no-cache");
        expect(seen["/dest"]["accept-language"]).toBe("en-US");

        await fetchTool("http://origin-a.test/start-same", { headers }, limits);
        expect(seen["/dest-same"]["x-custom-auth"]).toBe("secret-token-value");
      },
    );
  });

  test("psychoscript run abort threads call.signal into in-flight fetch and aborts worker IPC non-reusably", async () => {
    await withTempDir("code-mode-abort-", async (ws) => {
      let responseClosed = false;
      await withCountingFetchFixture(
        (_req, res) => { res.on("close", () => { responseClosed = true; }); },
        async (url, _limits, hits) => {
          const controller = new AbortController();
          const pending = runDirectScript(ws, `return await fetch(${JSON.stringify(url)});`, { timeoutMs: 15_000, maxToolCalls: 10, mcpServerNames: [], signal: controller.signal });
          for (let i = 0; i < 300 && hits() < 1; i += 1) await new Promise((r) => setTimeout(r, 10));
          expect(hits()).toBe(1);
          controller.abort("test abort");
          await expect(pending).rejects.toBeInstanceOf(DiagnosticError);
          for (let i = 0; i < 100 && !responseClosed; i += 1) await new Promise((r) => setTimeout(r, 10));
          expect(responseClosed).toBe(true);
        },
      );
      await withWorkerFixture(async (worker) => {
        worker.send({ type: "run", mcpServerNames: ["mcp"], code: "return await tools.mcp.echo({ value: 1 });", keepAlive: true });
        await worker.next((message) => message.type === "mcp_call");
        worker.send({ type: "abort" });
        const done = await worker.next((message) => message.type === "done");
        expect(done.ok).toBe(false);
        expect(done.reusable).toBe(false);
        const exit = await worker.exited;
        expect(exit.timedOut).toBe(false);
        expect(exit.code).toBe(0);
      });
    });
  });

  test("readTool validates lineNumbers before checkExternalPath", async () => {
    await withTempDirs(["cm-read-early-ws-", "cm-read-early-ext-"], async ([ws, extDir]) => {
      const extFile = path.join(extDir!, "note.txt");
      fs.writeFileSync(extFile, "hello\n", "utf8");
      let checked = 0;
      await expect(runDirectScript(ws!, `return await tools.read({ path: ${JSON.stringify(extFile)}, lineNumbers: "yes" });`, {}, {
        search: async () => [],
        call: async () => null,
        checkExternalPath: async () => { checked += 1; return { allowed: true }; },
      })).rejects.toThrow("lineNumbers must be a boolean");
      expect(checked).toBe(0);
    });
  });

  test("webfetchTool rejects binary Content-Type on headers before consuming body", async () => {
    let bodySent = false;
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    let resClosed = false;
    await withFetchServer(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.flushHeaders();
        res.on("close", () => {
          resClosed = true;
          if (bodyTimer) { clearTimeout(bodyTimer); bodyTimer = undefined; }
        });
        bodyTimer = setTimeout(() => {
          bodyTimer = undefined;
          bodySent = true;
          res.end(Buffer.alloc(1024, 0xff));
        }, 150);
      },
      async () => {
        await expect(webfetchTool(
          { url: "http://example.test/bin", format: "raw" },
          { maxFileBytes: 1024, maxOutputBytes: 4096, maxToolCalls: 4, timeoutMs: 5_000 },
        )).rejects.toThrow('webfetch rejected non-textual content type "application/octet-stream": binary content can be fetched via global fetch() and arrayBuffer()');
        for (let i = 0; i < 50 && !resClosed; i += 1) await new Promise((r) => setTimeout(r, 10));
        expect(resClosed).toBe(true);
        expect(bodySent).toBe(false);
      },
    );
    if (bodyTimer) clearTimeout(bodyTimer);
  });

  test("streaming grepTool handles >64 KB files with long un-newlined lines", async () => {
    await withTempDir("cm-grep-long-line-", async (ws) => {
      const longLine = `${"a".repeat(140 * 1024)}NEEDLE_END`;
      const crlfLine = `${"b".repeat(64 * 1024 - 1)}\r\nNEEDLE_CRLF`;
      fs.writeFileSync(path.join(ws, "long.txt"), `${longLine}\n${crlfLine}`, "utf8");
      const res = await runDirectScript(ws, 'return await tools.grep({ pattern: "NEEDLE_END|NEEDLE_CRLF", path: "long.txt" });', { maxFileBytes: 512 * 1024 });
      const matches = res.output.result.matches as Array<{ line: number; text: string }>;
      expect(matches.map((m) => m.line)).toEqual([1, 3]);
      expect(matches[0]!.text).toContain("NEEDLE_END");
      expect(matches[1]!.text).toContain("NEEDLE_CRLF");
    });
  });

  test("scanReadLineWindow matches reference newline slicing across head, middle, out-of-range, and negative tail CRLF reads", () => {
    const refScan = (text: string, offset: number, limit: number) => {
      const newlines: number[] = [];
      for (let pos = text.indexOf("\n"); pos !== -1; pos = text.indexOf("\n", pos + 1)) newlines.push(pos);
      const totalLines = newlines.length + 1;
      let startOffset = offset, tail = false;
      if (offset < 0) { startOffset = Math.max(1, totalLines + offset + 1); tail = true; }
      else if (offset > totalLines && totalLines > 0) { startOffset = Math.max(1, totalLines - limit + 1); tail = true; }
      const startIdx = startOffset - 1, endIdx = Math.min(totalLines, startIdx + limit);
      const windowed = totalLines > limit + 128;
      const winStart = windowed ? Math.max(0, startIdx - 64) : 0;
      const winEnd = windowed ? Math.min(totalLines, endIdx + 64) : totalLines;
      let rangeStart = 0, rangeEnd = text.length;
      if (windowed && winStart > 0) rangeStart = newlines[winStart - 1]! + 1;
      if (windowed && winEnd < totalLines) { const nl = newlines[winEnd - 1]!; rangeEnd = nl > rangeStart && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl; }
      const rawSlice = windowed ? text.slice(rangeStart, rangeEnd) : text;
      const rawText = rawSlice.includes("\r") ? rawSlice.replaceAll("\r\n", "\n") : rawSlice;
      return { totalLines, startOffset, tail, startIdx, endIdx, winStart, winEnd, windowed, rawText };
    };
    const crlfLarge = Array.from({ length: 1_500 }, (_, i) => `line-${i + 1}`).join("\r\n");
    const crlfSmall = Array.from({ length: 120 }, (_, i) => `small-${i + 1}`).join("\r\n");
    const cases: Array<[string, number, number]> = [
      [crlfLarge, 1, 20],
      [crlfLarge, 750, 25],
      [crlfLarge, 1_490, 20],
      [crlfLarge, 5_000, 20],
      [crlfLarge, -15, 20],
      [crlfLarge, -500, 10],
      [crlfLarge, -2_000, 10],
      [crlfLarge, 0, 10],
      [crlfSmall, 1, 20],
      [crlfSmall, 500, 20],
      [crlfSmall, -10, 20],
    ];
    for (const [text, offset, limit] of cases) {
      const actual = scanReadLineWindow(text, offset, limit);
      expect(actual).toEqual(refScan(text, offset, limit));
      expect(actual.totalLines).toBeGreaterThan(0);
      expect(typeof actual.rawText).toBe("string");
    }
  });
});

describe("namespace-less bare MCP plugin tools", () => {
  test(
    "bare plugin tool calls proxy to the opencode-plugin-tools sentinel server",
    async () => {
      await withWorkerFixture(async (worker) => {
        worker.send({ type: "run", mcpServerNames: [CODE_MODE_PLUGIN_TOOL_TARGET], bareMcpToolNames: ["openchamber"], code: "return await tools.openchamber({ action: 'models.list' });" });
        const call = await worker.next((message) => message.type === "mcp_call");
        expect(call.server).toBe(CODE_MODE_PLUGIN_TOOL_TARGET);
        expect(call.tool).toBe("openchamber");
        expect(call.args.action).toBe("models.list");
        worker.send({ type: "mcp_response", id: call.id, ok: true, value: { ok: true } });
        const done = await nextMessage(worker, "done");
        expectCleanExit(await worker.exited);
        expect(done.ok).toBe(true);
        expect(done.output.result.ok).toBe(true);
        expect(worker.messages.filter((message) => message.type === "mcp_call")).toHaveLength(1);
      });
    },
    WORKER_TEST_TIMEOUT_MS,
  );

  workerTest(
    "builtin tools take precedence over bare plugin tool names without MCP calls",
    "return typeof tools.read;",
    ({ worker, done }) => {
      expect(done.output.result).toBe("function");
      expect(worker.messages.some((message) => message.type === "mcp_call")).toBe(false);
    },
    { extra: { mcpServerNames: [], bareMcpToolNames: ["read"] } },
  );

  workerTest(
    "calling an MCP server name as a bare tool keeps the namespace error",
    "return await tools.mcp({});",
    ({ done }) => {
      expect(typeof done.error).toBe("string");
      expect(done.error).toContain("is an MCP namespace");
    },
    { extra: { mcpServerNames: ["mcp"], bareMcpToolNames: [] }, ok: false },
  );
});

describe("Code Mode PEM redaction across read windows and grep paths", () => {
  test("read redacts PEM blocks crossing the windowed line-slice boundary", async () => {
    await withTempDir("cm-read-windowed-pem-", async (ws) => {
      const pemLines = [
        "-----BEGIN RSA PRIVATE KEY-----",
        ...Array.from({ length: 220 }, (_, i) => `MIIEowIBAAKCAQEAwindowsecret${String(i).padStart(3, "0")}`),
        "-----END RSA PRIVATE KEY-----",
      ];
      const visible = Array.from({ length: 300 }, (_, i) => `visible-${i}`);
      fs.writeFileSync(path.join(ws, "windowed-pem.txt"), [...pemLines, ...visible].join("\n"), "utf8");
      const res = await runDirectScript(ws, 'return { mid: await tools.read({ path: "windowed-pem.txt", offset: 120, limit: 10, lineNumbers: true }), tail: await tools.read({ path: "windowed-pem.txt", offset: 210, limit: 25, lineNumbers: true }) };', { maxFileBytes: 512 * 1024 });
      const { mid, tail } = res.output.result;
      expect(mid.content).not.toContain("windowsecret");
      expect(mid.content.split("\n")).toEqual(Array.from({ length: 10 }, (_, i) => `${120 + i}: [REDACTED]`));
      expect(tail.content).not.toContain("windowsecret");
      const tailLines = tail.content.split("\n");
      expect(tailLines.slice(0, 13)).toEqual(Array.from({ length: 13 }, (_, i) => `${210 + i}: [REDACTED]`));
      expect(tailLines.slice(13)).toEqual(Array.from({ length: 12 }, (_, i) => `${223 + i}: visible-${i}`));
      for (const text of [mid.content, tail.content]) {
        expect(text).not.toContain("-----BEGIN");
        expect(text).not.toContain("-----END");
        expect(text).not.toContain("MIIEowIBAAKCAQEA");
      }
    });
  });

  test("grep redacts PEM blocks in both in-memory and streaming files", async () => {
    await withTempDir("cm-grep-pem-", async (ws) => {
      const pem = [
        "-----BEGIN RSA PRIVATE KEY-----",
        "MIIEowIBAAKCAQEAgreppemsecret123",
        "abcdefghijklmnopqrstuvwxyz",
        "-----END RSA PRIVATE KEY-----",
      ];
      fs.writeFileSync(path.join(ws, "small-pem.txt"), ["visible before", ...pem, "visible after"].join("\n"), "utf8");
      fs.writeFileSync(path.join(ws, "large-pem.txt"), ["x".repeat(70_000), ...pem, "visible after"].join("\n"), "utf8");
      const res = await runDirectScript(ws, [
        'const pattern = "visible|BEGIN|PRIVATE|MIIE|END";',
        'return { small: await tools.grep({ pattern, path: "small-pem.txt" }), large: await tools.grep({ pattern, path: "large-pem.txt" }) };',
      ].join("\n"), { maxFileBytes: 512 * 1024 });
      const { small, large } = res.output.result;
      expect(small.matches.map((m: { line: number }) => m.line)).toEqual([1, 6]);
      expect(small.matches.map((m: { text: string }) => m.text)).toEqual(["visible before", "visible after"]);
      expect(large.matches.map((m: { line: number }) => m.line)).toEqual([6]);
      expect(large.matches.map((m: { text: string }) => m.text)).toEqual(["visible after"]);
      for (const text of [JSON.stringify(small), JSON.stringify(large)]) {
        expect(text).not.toContain("-----BEGIN");
        expect(text).not.toContain("-----END");
        expect(text).not.toContain("MIIEowIBAAKCAQEAgreppemsecret123");
      }
    });
  });
});

describe("Bugs 44-45: PEM redaction and HTML placeholder nesting", () => {
  test("Bugs 44: read redacts long, prefixed, and digit-label PEM blocks", async () => {
    await withTempDir("cm-bug44-pem-", async (ws) => {
      const longBody = "MIIEowIBAAKCAQEA" + "A".repeat(20_000);
      fs.writeFileSync(path.join(ws, "long-pem.txt"), ["-----BEGIN PRIVATE KEY-----", longBody, "-----END PRIVATE KEY-----", "after long"].join("\n"), "utf8");
      fs.writeFileSync(path.join(ws, "export-pem.txt"), ['export K="-----BEGIN PRIVATE KEY-----', "exportpemsecret123", '-----END PRIVATE KEY-----"', "after export"].join("\n"), "utf8");
      fs.writeFileSync(path.join(ws, "pkcs7-pem.txt"), ["-----BEGIN PKCS7-----", "SECRET", "-----END PKCS7-----", "after pkcs7"].join("\n"), "utf8");
      const res = await runDirectScript(ws, [
        "return {",
        '  long: await tools.read({ path: "long-pem.txt", lineNumbers: true }),',
        '  exported: await tools.read({ path: "export-pem.txt", lineNumbers: true }),',
        '  pkcs7: await tools.read({ path: "pkcs7-pem.txt", lineNumbers: true }),',
        "};",
      ].join("\n"), { maxFileBytes: 512 * 1024 });
      const { long, exported, pkcs7 } = res.output.result;
      expect(long.totalLines).toBe(4);
      expect(long.content).toBe("1: [REDACTED]\n2: [REDACTED]\n3: [REDACTED]\n4: after long");
      expect(exported.totalLines).toBe(4);
      expect(exported.content).toBe("1: [REDACTED]\n2: [REDACTED]\n3: [REDACTED]\n4: after export");
      expect(pkcs7.totalLines).toBe(4);
      expect(pkcs7.content).toBe("1: [REDACTED]\n2: [REDACTED]\n3: [REDACTED]\n4: after pkcs7");
      for (const text of [JSON.stringify(long), JSON.stringify(exported), JSON.stringify(pkcs7)]) {
        expect(text).not.toContain("-----BEGIN");
        expect(text).not.toContain("-----END");
        expect(text).not.toContain("SECRET");
        expect(text).not.toContain("exportpemsecret123");
      }
      expect(JSON.stringify(long)).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    });
  });

  test("Bugs 45: nested placeholders survive and encoded placeholders do not alias", () => {
    expect(htmlToMarkdown("<strong><code>x</code></strong>")).toBe("**`x`**");
    expect(htmlToMarkdown("<blockquote><pre>hi</pre></blockquote>")).toBe("> ```\n> hi\n> ```");
    const entity = htmlToMarkdown("<pre>BIG</pre><p>&#0;MD0&#0; &#0;MD0&#0;</p>");
    expect(entity).not.toContain("\u0000");
    expect(entity.match(/BIG/g)).toHaveLength(1);
    expect(entity).toContain("```\nBIG\n```");
  });
});

describe("Bugs 46-48: code-mode fetch, webfetch, cache, BOM, globstar, and surrogate limits", () => {
  test("Bugs 46(a): webfetch JSON enforces maxChars and maxOutputBytes", async () => {
    const body = JSON.stringify({ data: "a".repeat(200) });
    await withWebfetchFixture(body, "application/json", async (url, limits) => {
      await expect(webfetchTool({ url, format: "json", maxChars: 100 }, limits)).rejects.toThrow(
        "webfetch JSON response exceeded 100-char maxChars limit",
      );
      await expect(webfetchTool({ url, format: "json" }, { ...limits, maxOutputBytes: 120 })).rejects.toThrow(
        "webfetch JSON response exceeded 120-byte output limit",
      );
    });
  });

  test("Bugs 46(b): script fetch rejects non-plain init values with zero requests", async () => {
    await withTempDir("cm-bug46-init-", async (ws) => {
      await withCountingFetchFixture(
        (_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("hello");
        },
        async (url, _limits, hits) => {
          for (const literal of ["123", "[]", "null", "\"str\""]) {
            const rejection = await runDirectScript(ws, `await fetch(${JSON.stringify(url)}, ${literal}); return 1;`, { maxFileBytes: 512 * 1024 }).then(
              () => null,
              (err: unknown) => err,
            );
            expect(rejection).toBeInstanceOf(DiagnosticError);
            if (!(rejection instanceof DiagnosticError)) throw new Error("expected DiagnosticError");
            expect(rejection.diagnostic.kind).toBe("InvalidToolInput");
            expect(String(rejection.diagnostic.message)).toContain("fetch init must be a plain object");
          }
          expect(hits()).toBe(0);
        },
      );
    });
  });

  test("Bugs 47(a): pinned agent LRU eviction keeps in-flight requests alive", async () => {
    const pendingResponses: http.ServerResponse[] = [];
    let arrived = 0;
    let resolveFirst: (() => void) | undefined;
    let resolveAllArrived: (() => void) | undefined;
    const firstArrived = new Promise<void>((resolve) => { resolveFirst = resolve; });
    const allArrived = new Promise<void>((resolve) => { resolveAllArrived = resolve; });
    await withFetchServer(
      (_req, res) => {
        pendingResponses.push(res);
        arrived += 1;
        if (arrived === 1) resolveFirst?.();
        if (arrived === 17) resolveAllArrived?.();
      },
      async () => {
        const limits = { maxFileBytes: 4096, maxOutputBytes: 4096, maxToolCalls: 100, timeoutMs: 5_000 };
        const track = (pending: Promise<any>) => pending.then(
          (value) => ({ fulfilled: true as const, value }),
          (error) => ({ fulfilled: false as const, error }),
        );
        const first = track(fetchTool("http://origin-0.test:4000/first", undefined, limits));
        await firstArrived;
        const rest = Array.from({ length: 16 }, (_, i) => track(fetchTool(`http://origin-${i + 1}.test:${4001 + i}/item`, undefined, limits)));
        expect(rest).toHaveLength(16);
        await allArrived;
        for (const res of pendingResponses) {
          if (res.destroyed || res.writableEnded) continue;
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("ok");
        }
        const settled = await Promise.all([first, ...rest]);
        expect(settled.map((item) => item.fulfilled)).toEqual(Array(17).fill(true));
        const results = settled.map((item) => {
          if (!item.fulfilled) throw item.error;
          return item.value;
        });
        expect(results.map((r) => r.status)).toEqual(Array(17).fill(200));
        expect(results.map((r) => r.ok)).toEqual(Array(17).fill(true));
      },
    );
  });

  test("Bugs 47(b): script fetch keeps 30s default timeout when init.signal is omitted", async () => {
    await withTempDir("cm-bug47-timeout-", async (ws) => {
      await withWebfetchFixture("hello", "text/plain", async (url) => {
        const originalSetTimeout = globalThis.setTimeout;
        const delays: number[] = [];
        const timerGlobal = globalThis as unknown as { setTimeout: typeof setTimeout };
        timerGlobal.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
          delays.push(Number(delay));
          return originalSetTimeout(handler, delay, ...args);
        }) as typeof setTimeout;
        try {
          const res = await runDirectScript(ws, `const r = await fetch(${JSON.stringify(url)}); return await r.text();`, { timeoutMs: 55_000, maxFileBytes: 512 * 1024 });
          expect(res.output.result).toBe("hello");
        } finally {
          globalThis.setTimeout = originalSetTimeout;
        }
        expect(delays.filter((delay) => delay === 30_000).length).toBe(1);
      });
    });
  });

  test("Bugs 47(b): fetchTool aborts on callSignal and composes it with a user signal", async () => {
    await withCountingFetchFixture(
      () => {
        // Held response: only an abort can settle the request before its timeout.
      },
      async (url, limits, hits) => {
        const raceError = async (pending: Promise<unknown>) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const deadline = new Promise<"pending">((resolve) => {
            timer = setTimeout(() => resolve("pending"), 300);
          });
          try {
            const outcome = await Promise.race([
              pending.then(() => "resolved", (err: unknown) => err),
              deadline,
            ]);
            expect(outcome).not.toBe("pending");
            expect(outcome).not.toBe("resolved");
            return outcome as Error;
          } finally {
            if (timer) clearTimeout(timer);
          }
        };

        const callController = new AbortController();
        const callPending = fetchTool(url, { timeoutMs: 1_000 }, limits, callController.signal);
        for (let i = 0; i < 200 && hits() < 1; i += 1) await new Promise((r) => setTimeout(r, 10));
        expect(hits()).toBe(1);
        callController.abort();
        const callError = await raceError(callPending);
        expect(["AbortError", "Error"]).toContain(callError.name);

        const userController = new AbortController();
        const bothPending = fetchTool(url, { signal: userController.signal, timeoutMs: 1_000 }, limits, new AbortController().signal);
        for (let i = 0; i < 200 && hits() < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
        expect(hits()).toBe(2);
        userController.abort();
        const userError = await raceError(bothPending);
        expect(["AbortError", "Error"]).toContain(userError.name);
      },
    );
  });

  test("Bugs 48(a): small-file grep strips a leading UTF-8 BOM for anchored patterns", async () => {
    await withTempDir("cm-bug48-bom-", async (ws) => {
      fs.writeFileSync(path.join(ws, "bom.txt"), "\uFEFFneedle\nsecond\n", "utf8");
      const res = await runDirectScript(ws, 'return await tools.grep({ pattern: "^needle", path: "bom.txt" });', { maxFileBytes: 512 * 1024 });
      const matches = res.output.result.matches as Array<{ line: number; text: string }>;
      expect(matches.map((m) => [m.line, m.text])).toEqual([[1, "needle"]]);
    });
  });

  test("Bugs 48(b): glob collapses redundant consecutive globstar segments", async () => {
    await withTempDir("cm-bug48-glob-", async (ws) => {
      fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
      fs.mkdirSync(path.join(ws, "a", "x"), { recursive: true });
      for (const file of ["a.ts", path.join("sub", "a.ts"), path.join("a", "b"), path.join("a", "x", "b")]) {
        fs.writeFileSync(path.join(ws, file), "x", "utf8");
      }
      const res = await runDirectScript(ws, 'return { ts: await tools.glob({ pattern: "**/**/*.ts" }), nested: await tools.glob({ pattern: "a/**/**/b" }) };', { maxFileBytes: 512 * 1024 });
      expect(res.output.result.ts).toEqual({ files: ["a.ts", "sub/a.ts"], truncated: false });
      expect(res.output.result.nested).toEqual({ files: ["a/b", "a/x/b"], truncated: false });
    });
  });

  test("Bugs 48(c): webfetch maxChars slicing does not split a surrogate pair", async () => {
    const body = "a".repeat(99) + "😀";
    await withWebfetchFixture(body, "text/plain", async (url, limits) => {
      const result = await webfetchTool({ url, format: "raw", maxChars: 100 }, limits);
      expect(result.truncated).toBe(true);
      expect(result.content).toBe("a".repeat(99));
      expect(result.content.charCodeAt(result.content.length - 1)).toBe(97);
    });
  });
});

describe("Bugs 32-33: grep window/PEM redaction and htmlToMarkdown nesting", () => {
  const htmlCases: ReadonlyArray<{
    readonly name: string;
    readonly html: string;
    readonly exact?: string;
    readonly contains?: readonly string[];
    readonly excludes?: readonly string[];
  }> = [
    {
      name: "resolves a pre block nested inside a list item",
      html: '<ul><li><pre><code class="language-js">a();\n\nb();</code></pre></li></ul>',
      contains: ["- ", "```js", "a();\n\nb();"],
      excludes: ["<pre", "<code", "\u0000"],
    },
    {
      name: "resolves a pre block nested inside a table cell",
      html: "<table><tr><td><pre>x</pre></td></tr></table>",
      contains: ["| ", "```", "x"],
      excludes: ["<pre", "\u0000"],
    },
    {
      name: "preserves decoded entities through nested emphasis tags",
      html: "<strong><em>&amp;lt;</em></strong>",
      exact: "***&lt;***",
    },
    {
      name: "preserves decoded entities through nested code tags",
      html: "<strong><code>&amp;lt;</code></strong>",
      exact: "**`&lt;`**",
    },
    {
      name: "preserves a single decode inside nested link and strong tags",
      html: '<a href="https://example.com/"><strong>&amp;amp;</strong></a>',
      exact: "[**&amp;**](https://example.com/)",
    },
    {
      name: "preserves multiple blank lines inside pre code blocks",
      html: '<pre><code class="language-ts">line1\n\n\nline2</code></pre>',
      exact: "```ts\nline1\n\n\nline2\n```",
    },
    {
      name: "preserves consecutive blank lines inside pre blocks",
      html: "<pre><code>alpha\n\n\n\nomega</code></pre>",
      exact: "```\nalpha\n\n\n\nomega\n```",
    },
  ];
  test.each(htmlCases)("B33 $name", ({ html, exact, contains, excludes }) => {
    const md = htmlToMarkdown(html, "https://example.com/");
    if (exact !== undefined) expect(md).toBe(exact);
    for (const fragment of contains ?? []) expect(md).toContain(fragment);
    for (const fragment of excludes ?? []) expect(md).not.toContain(fragment);
  });

  const grepCases: ReadonlyArray<{
    readonly name: string;
    readonly files: Readonly<Record<string, string>>;
    readonly code: string;
    readonly check: (result: any) => void;
  }> = [
    {
      name: "scrubs long lines before windowing when the key name is outside the window",
      files: {
        "long-secret.txt": "token=" + "a".repeat(800) + "LEAKMEneedle" + "b".repeat(300) + "\n",
      },
      code: [
        'const line = await tools.grep({ pattern: "needle", path: "long-secret.txt" });',
        'const multi = await tools.grep({ pattern: "needle", path: "long-secret.txt", multiline: true });',
        "return { line, multi };",
      ].join("\n"),
      check: (result) => {
        for (const grep of [result.line, result.multi]) {
          expect(grep.matches).toHaveLength(1);
          expect(grep.matches[0].text).toBe("token=[REDACTED]");
        }
        expect(JSON.stringify(result)).not.toContain("LEAKME");
      },
    },
    {
      name: "redacts PEM blocks before multiline regex matching",
      files: {
        "pem-multi.txt": ["visible before", "-----BEGIN PRIVATE KEY-----", "MIIEsecretbody", "-----END PRIVATE KEY-----", "visible needle"].join("\n") + "\n",
      },
      code: [
        'const pattern = "MIIEsecret";',
        'const matches = await tools.grep({ pattern, path: "pem-multi.txt", multiline: true });',
        'const files = await tools.grep({ pattern, path: "pem-multi.txt", multiline: true, filesOnly: true });',
        'const visible = await tools.grep({ pattern: "needle", path: "pem-multi.txt", multiline: true, contextLines: 1 });',
        "return { matches, files, visible };",
      ].join("\n"),
      check: (result) => {
        expect(result.matches.matches).toEqual([]);
        expect(result.files.files).toEqual([]);
        expect(result.visible.matches).toHaveLength(1);
        expect(result.visible.matches[0]).toMatchObject({ line: 5, text: "visible needle", before: ["[REDACTED]"] });
      },
    },
  ];
  test.each(grepCases)("B32 $name", async ({ files, code, check }) => {
    await withTempDir("cm-b32-", async (ws) => {
      for (const [rel, content] of Object.entries(files)) writeWorkspaceFile(ws, rel, content);
      const res = await runDirectScript(ws, code, { maxFileBytes: 512 * 1024 });
      check(res.output.result);
    });
  });
});

type HostCall = (code: string) => Promise<{ readonly isError: boolean; readonly payload: any; readonly text: string }>;

function withHost(root: string, fn: (call: HostCall) => Promise<any>, permissionAssert?: (req: any) => Promise<void> | void): Promise<any> {
  return withCodeModeHostSession(root, "sess-cm", permissionAssert, fn);
}

function withHostDir(prefix: string, fn: (root: string, call: HostCall) => Promise<void>, permissionAssert?: any): Promise<void> {
  return withTempDir(prefix, (root) => withHost(root, (call) => fn(root, call), permissionAssert));
}

function runDirectScript(ws: string, code: string, options: Record<string, unknown> = {}, bridge: any = { search: async () => [], call: async () => null }): Promise<any> {
  return executeCodeModeScript(
    { code, workspaceRoot: ws, timeoutMs: 5_000, maxOutputBytes: 65_536, maxFileBytes: 65_536, ...options },
    bridge,
  );
}

async function withTempDirs<T>(prefixes: readonly string[], fn: (dirs: string[]) => Promise<T>): Promise<T> {
  const step = (index: number, dirs: string[]): Promise<T> =>
    index === prefixes.length ? fn(dirs) : withTempDir(prefixes[index]!, (dir) => step(index + 1, [...dirs, dir]));
  return step(0, []);
}

async function runSwapCase(root: string, swapDir: string, extA: string, code: string, swapTarget: string, symlinkType: "junction" | "dir"): Promise<unknown> {
  try {
    await runDirectScript(root, code, { maxToolCalls: 10 }, {
      search: async () => [],
      call: async () => ({}),
      checkExternalPath: async () => {
        fs.rmSync(swapDir, { recursive: true, force: true });
        fs.symlinkSync(swapTarget, swapDir, symlinkType);
        return { boundary: extA };
      },
    });
    return undefined;
  } catch (err) {
    return err;
  }
}
