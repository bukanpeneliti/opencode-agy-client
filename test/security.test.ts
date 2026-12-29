import { describe, expect, test } from "bun:test";
import http from "node:http";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { editDistance, formatError, hasNonDriveColon, isPathInsideRoot, isSensitiveExternalPath, isSensitiveRelativePath, isSensitiveResource, matchesSensitiveGlobToken, mightContainSecret, scrubDeepValue, scrubSecrets, suggestNames, toPosixPath, trimUtf8, trimUtf8Tail, truncateMiddleUtf8, truncateUtf8, utf8SafePrefixEnd, utf8SafeSuffixStart } from "../src/security.mjs";
import { deriveSafeShellSavePattern, isUnsafeWorkspacePath } from "../src/session-permissions.js";
import { requestPinnedTarget } from "../src/code-mode-mcp.mjs";
import { resolveCodeModeMcpTargets } from "../src/code-mode-config.js";

const REF_SENSITIVE_QUERY_WORDS = new Set(["token", "secret", "password", "passwd", "pwd", "key", "signature", "sig", "credential", "credentials", "auth", "authorization", "apikey", "jwt", "bearer"]);
const refIsSensitiveQueryName = (name: string) =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some((w) => REF_SENSITIVE_QUERY_WORDS.has(w));
const refDecodeQueryName = (name: string) => {
  if (!name.includes("%")) return name;
  try { return decodeURIComponent(name); } catch { return name; }
};

function referenceScrubSecrets(text: string, secrets?: readonly string[]): string {
  if (!text) return text;
  let scrubbed: string = text;
  if (secrets) {
    const sorted = [...secrets].filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length);
    for (const v of sorted) scrubbed = scrubbed.split(v).join("[REDACTED]");
  }
  return scrubbed
    .replace(/(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]{0,16384}?-----END [A-Z ]+-----["']?/gi, "[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s?#:]*)(?::([^/\s?#]*))?@/gi, (match: string, scheme: string, user: string, password?: string) =>
      !user && !password ? match : password === undefined ? `${scheme}[REDACTED]@` : `${scheme}[REDACTED]:[REDACTED]@`,
    )
    .replace(/([?&])((?:[A-Za-z0-9_.+~-]|%[0-9A-Fa-f]{2})+)=((?:\\.|[^&#\s"'])+)/g, (match: string, sep: string, name: string) =>
      refIsSensitiveQueryName(refDecodeQueryName(name)) ? `${sep}${name}=[REDACTED]` : match,
    )
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(authorization|proxy-authorization|x-api-key|cookie|set-cookie)\s*:\s*([^\r\n]+)/gi, (_m: string, h: string) => `${h}: [REDACTED]`)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]")
    .replace(/\b1\/\/[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{6,}/g, "[REDACTED]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, "[REDACTED]")
    .replace(/\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/g, "[REDACTED]")
    .replace(/\b(?:npm|hf)_[A-Za-z0-9]{16,}\b/g, "[REDACTED]")
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{4,}/g, "[REDACTED]")
    .replace(
      /\b(password|passwd|pwd|token|secret|api[-_]key|apikey|access[-_]key|private[-_]key|client[-_]secret|accessToken|clientSecret|privateKey|refreshToken|authToken|secretKey|accessKey|[A-Z0-9_-]+[-_](?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|`(?:[^`\\\r\n]|\\.)*`|["'`][^\s]*|[^\s"'`{}()[\],;][^\s"'`]*)/gi,
      (_m: string, name: string) => `${name}=[REDACTED]`,
    );
}

const prefixPayloads = [
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123",
  "ya29.AbCdEfGhij123456",
  "1//0gAbCdEfGhij123456",
  "sk-1234567890abcdef",
  "AIzaSyD1234567890abcd",
  "ghp_1234567890abcdefghij",
  "gho_1234567890abcdefghij",
  "ghu_1234567890abcdefghij",
  "ghs_1234567890abcdefghij",
  "ghr_1234567890abcdefghij",
  "github_pat_1234567890abcdefghijklmnop",
  "sk_live_1234567890abcd",
  "sk_test_1234567890abcd",
  "npm_1234567890abcdef",
  "hf_1234567890abcdef",
  "glpat-1234567890abcdef",
  "AKIAIOSFODNN7EXAMPLE",
  "ASIAIOSFODNN7EXAMPLE",
  "xoxb-1234567890-abcdef",
  "xoxa-1234567890-abcdef",
  "xoxp-1234567890-abcdef",
  "xoxr-1234567890-abcdef",
  "xoxs-1234567890-abcdef",
];

const LONG_PAD = "prose words with: colons = equals and commas, ".repeat(16);

async function withLoopbackServer(handler: http.RequestListener, run: (port: number) => Promise<void>): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { await run((server.address() as { readonly port: number }).port); } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

function expectScrubCoverage(shortText: string, longText: string, payload: string): void {
  for (const text of [shortText, longText]) {
    const out = scrubSecrets(text);
    expect(out).not.toContain(payload);
    expect(out).toContain("[REDACTED]");
  }
}

const lowerAlnum = (minLength: number, maxLength: number) =>
  gen.string({ charset: "alphanumeric", minLength, maxLength }).map((value) => value.toLowerCase());

const benignFragment = gen.constantFrom("alpha ", " beta", "gamma: ", " value=", "delta.", "", " \n");

const secretsAndText = gen
  .tuple(
    gen.array(lowerAlnum(1, 4), { minLength: 1, maxLength: 4 }),
    gen.array(benignFragment, { minLength: 1, maxLength: 3 }),
  )
  .map(([bases, fragments]) => {
    const secrets: string[] = [];
    for (const base of bases) {
      secrets.push(`sec_${base}`);
      secrets.push(`sec_${base}${base[0] ?? ""}`);
      if (base.length > 1) secrets.push(`sec_${base.slice(0, 2)}`);
      if (base.length > 2) secrets.push(`sec_${base.slice(0, base.length - 1)}`);
    }
    let text = "";
    for (let index = 0; index < secrets.length; index += 1) {
      text += `${fragments[index % fragments.length] ?? ""}${secrets[index]}`;
    }
    text += fragments[fragments.length - 1] ?? "";
    return { secrets, text };
  });

propTest(
  "scrubSecrets removes all provided secrets and is idempotent",
  property(secretsAndText, ({ secrets, text }) => {
    const out = scrubSecrets(text, secrets);
    for (const secret of secrets) {
      expect(out).not.toContain(secret);
    }
    expect(scrubSecrets(out, secrets)).toBe(out);
  }),
);

const token = lowerAlnum(8, 12);

const caseMode = gen.constantFrom("lower", "upper", "mixed");
const caseMask = gen.array(gen.bool(), { minLength: 24, maxLength: 24 });

function applyCase(name: string, mode: "lower" | "upper" | "mixed", mask: readonly boolean[]): string {
  if (mode === "lower") return name.toLowerCase();
  if (mode === "upper") return name.toUpperCase();
  return [...name]
    .map((char, index) => (mask[index % mask.length] ? char.toUpperCase() : char.toLowerCase()))
    .join("");
}

const sensitivePath = gen
  .tuple(
    gen.array(gen.constantFrom("src", "app", "nested"), { minLength: 1, maxLength: 3 }),
    gen.constantFrom(
      ".env",
      ".env.local",
      ".ssh",
      "id_rsa",
      "credentials.json",
      "service-account.json",
      "secret.pem",
    ),
    caseMode,
    caseMask,
    gen.constantFrom("", ".", " ", ". ", ".."),
    gen.constantFrom("/", "\\"),
  )
  .map(([parents, name, mode, mask, trailing, separator]) => {
    const cased = applyCase(name, mode, mask);
    return [...parents, `${cased}${trailing}`].join(separator);
  });

const envTemplates = [".env.example", ".env.sample", ".env.template"];

propTest(
  "isSensitiveRelativePath blocks sensitive names across case, separators, and trailing dots or spaces",
  property(sensitivePath, (candidate) => {
    expect(isSensitiveRelativePath(candidate)).toBe(true);
    for (const template of envTemplates) {
      expect(isSensitiveRelativePath(`src/${template}`)).toBe(false);
    }
  }),
);

const safeSegments = gen.array(gen.constantFrom("a", "b", "dir1", "file.txt"), {
  minLength: 1,
  maxLength: 3,
});

propTest(
  "isPathInsideRoot accepts nested paths and rejects sibling escapes",
  property(safeSegments, (segments) => {
    const root = path.resolve("workspace-root");
    expect(isPathInsideRoot(root, path.join(root, ...segments))).toBe(true);
    const sibling = path.resolve(root, "..", "other-root", ...segments);
    expect(isPathInsideRoot(root, sibling)).toBe(false);
  }),
);

// --- Slice A #1: isSensitiveRelativePath colon segments, .gemini/config/skills exemption, .git, and extended credentials ---

const safeSkillSegment = gen.constantFrom("my-skill", "research", "docs_helper", "v2");
const safeSkillFile = gen.constantFrom("SKILL.md", "README.md", "notes.txt", "helper.ts");

const benignColonInput = gen.oneOf(
  gen.constantFrom("PATH", "HOME", "USERPROFILE", "NODE_ENV").map((v) => `$env:${v}`),
  gen.constantFrom("example.com/docs", "api.example.org/v1/items", "localhost:8080/health").map((u) => `https://${u}`),
  gen.constantFrom("work/file.txt", "repo/src/index.ts").map((p) => `--flag=C:\\${p.replaceAll("/", "\\")}`),
);

const sensitiveColonInput = gen.oneOf(
  gen.constantFrom("HEAD", "origin/main", "stash@{0}").flatMap((ref) =>
    gen.constantFrom(".env", ".env.local", "id_rsa", "credentials.json").map((name) => `${ref}:${name}`),
  ),
  gen.constantFrom(".env", ".env.prod", "credentials.json", "id_rsa", ".ssh").flatMap((name) =>
    gen.constantFrom("$DATA", "Zone.Identifier", "alt").map((stream) => `${name}::${stream}`),
  ),
);

const colonCase = gen.oneOf(
  benignColonInput.map((input) => ({ input, sensitiveWithoutColonBlock: false })),
  sensitiveColonInput.map((input) => ({ input, sensitiveWithoutColonBlock: true })),
);

propTest(
  "isSensitiveRelativePath handles colon segments according to blockColonSegments option",
  property(colonCase, ({ input, sensitiveWithoutColonBlock }) => {
    expect(isSensitiveRelativePath(input, { blockColonSegments: false })).toBe(sensitiveWithoutColonBlock);
    expect(isSensitiveRelativePath(input, { blockColonSegments: true })).toBe(true);
  })
    .example([{ input: "$env:PATH", sensitiveWithoutColonBlock: false }])
    .example([{ input: "https://example.com/docs", sensitiveWithoutColonBlock: false }])
    .example([{ input: "--flag=C:\\work\\file.txt", sensitiveWithoutColonBlock: false }])
    .example([{ input: "HEAD:.env", sensitiveWithoutColonBlock: true }])
    .example([{ input: ".env::$DATA", sensitiveWithoutColonBlock: true }]),
);

const extraCredentialName = gen.oneOf(
  gen.constantFrom("prod", "staging", "dev").map((prefix) => `${prefix}.tfvars`),
  gen.constantFrom("terraform.tfstate", "terraform.tfstate.backup", "terraform.tfstate.1234"),
  gen.constantFrom("deploy", "server").map((prefix) => `${prefix}.ppk`),
  gen.constantFrom("AuthKey", "apple").map((prefix) => `${prefix}.p8`),
  gen.constantFrom("auth.json", ".htpasswd", ".pgpass", ".my.cnf"),
);

const extendedSensitivityCase = gen.oneOf(
  // Exempt: .gemini/config/skills/<safe>/<safe>
  gen
    .tuple(safeSkillSegment, safeSkillFile, gen.constantFrom("/", "\\"))
    .map(([skill, file, sep]) => ({
      candidate: [".gemini", "config", "skills", skill, file].join(sep),
      blockGitDir: true,
      expected: false,
    })),
  // Traversal cancels .gemini/config/skills exemption
  gen
    .tuple(safeSkillSegment, gen.constantFrom("settings.json", "notes.txt"), gen.constantFrom("/", "\\"))
    .map(([skill, file, sep]) => ({
      candidate: [".gemini", "config", "skills", skill, "..", "..", file].join(sep),
      blockGitDir: false,
      expected: true,
    })),
  // Non-skills path under .gemini is still blocked
  gen
    .tuple(gen.constantFrom("settings.json", "oauth.json", "config/other/file.txt"), gen.constantFrom("/", "\\"))
    .map(([rest, sep]) => ({
      candidate: `.gemini${sep}${rest.replaceAll("/", sep)}`,
      blockGitDir: false,
      expected: true,
    })),
  // .git/* blocked iff blockGitDir is true
  gen
    .tuple(gen.constantFrom("config", "HEAD", "hooks/pre-commit"), gen.bool(), gen.constantFrom("/", "\\"))
    .map(([file, blockGitDir, sep]) => ({
      candidate: ["repo", ".git", ...file.split("/")].join(sep),
      blockGitDir,
      expected: blockGitDir,
    })),
  // Extra credential files blocked regardless of case, separator, and trailing dots/spaces
  gen
    .tuple(
      gen.constantFrom("infra", "deploy/keys", "config"),
      extraCredentialName,
      caseMode,
      caseMask,
      gen.constantFrom("", ".", " ", ".."),
      gen.constantFrom("/", "\\"),
    )
    .map(([dir, name, mode, mask, trailing, sep]) => ({
      candidate: `${dir.replaceAll("/", sep)}${sep}${applyCase(name, mode, mask)}${trailing}`,
      blockGitDir: false,
      expected: true,
    })),
);

propTest(
  "isSensitiveRelativePath exempts safe .gemini/config/skills paths while blocking traversal, .git, and extended credential files",
  property(extendedSensitivityCase, ({ candidate, blockGitDir, expected }) => {
    expect(isSensitiveRelativePath(candidate, { blockGitDir })).toBe(expected);
  })
    .example([{ candidate: ".gemini/config/skills/my-skill/SKILL.md", blockGitDir: true, expected: false }])
    .example([{ candidate: ".gemini/config/skills/../../settings.json", blockGitDir: false, expected: true }])
    .example([{ candidate: ".git/config", blockGitDir: true, expected: true }])
    .example([{ candidate: ".git/config", blockGitDir: false, expected: false }])
    .example([{ candidate: "infra/prod.tfvars", blockGitDir: false, expected: true }])
    .example([{ candidate: "infra/terraform.tfstate.backup", blockGitDir: false, expected: true }])
    .example([{ candidate: "keys/deploy.ppk", blockGitDir: false, expected: true }])
    .example([{ candidate: "keys/AuthKey.p8", blockGitDir: false, expected: true }])
    .example([{ candidate: "config/auth.json", blockGitDir: false, expected: true }])
    .example([{ candidate: "web/.htpasswd", blockGitDir: false, expected: true }])
    .example([{ candidate: "db/.pgpass", blockGitDir: false, expected: true }])
    .example([{ candidate: "db/.my.cnf", blockGitDir: false, expected: true }]),
);

// --- Slice A #3: deriveSafeShellSavePattern and isUnsafeWorkspacePath ---

const workspaceRoot = path.resolve("workspace-root");
const safeRelativeArg = gen.constantFrom("src/index.ts", "README.md", "test/security.test.ts", "package.json");
const shellVarName = gen.constantFrom("HOME", "FOO", "API_URL", "PATH");

const unsafeShellCommand = gen.oneOf(
  // Unquoted and double-quoted expansions
  shellVarName.flatMap((v) =>
    gen.constantFrom(
      `git status $${v}`,
      `git status "$${v}"`,
      `git status \${${v}}`,
      `git status "\${${v}}"`,
      `git status $(echo ${v})`,
      `git status "$(echo ${v})"`,
    ),
  ),
  // Backticks (unquoted, double-quoted, single-quoted)
  gen.constantFrom("git status `whoami`", 'git status "`whoami`"', "git status '`whoami`'"),
  // Compound operators and redirections
  gen.constantFrom("&&", "||", ";", "|", ">", ">>", "<").map((op) => `git status ${op} echo ok`),
  // Newlines
  gen.constantFrom("git status\nwhoami", "git status\r\nwhoami"),
  // Sensitive paths
  gen.constantFrom(".env", ".ssh/id_rsa", ".git/config", "config/credentials.json").map((p) => `cat ${p}`),
  // Parent traversal and outside-cwd paths
  gen.constantFrom(
    "cat ../outside.txt",
    "cat ~/notes.txt",
    "cat /etc/passwd",
    `cat ${path.resolve(workspaceRoot, "..", "other-project", "file.txt")}`,
  ),
);

propTest(
  "deriveSafeShellSavePattern returns undefined for expansions, compound ops, redirections, newlines, sensitive paths, and escapes",
  property(unsafeShellCommand, (command) => {
    expect(deriveSafeShellSavePattern(command, workspaceRoot)).toBeUndefined();
  })
    .example(['git status "$HOME"'])
    .example(["git status ${FOO}"])
    .example(["git status $(id)"])
    .example(["git status `id`"])
    .example(["git status && rm -rf ."])
    .example(["git status > out.txt"])
    .example(["git status\necho hi"])
    .example(["cat .env"])
    .example(["cat ../outside.txt"]),
);

const cleanShellCase = gen.oneOf(
  safeRelativeArg.map((arg) => ({ command: `cat ${arg}`, expected: "cat *" })),
  safeRelativeArg.map((arg) => ({ command: `cat ${path.join(workspaceRoot, arg)}`, expected: "cat *" })),
  gen.constantFrom("status", "diff", "log").flatMap((sub) =>
    gen.constantFrom("", " --stat", " src/index.ts").map((rest) => ({
      command: `git ${sub}${rest}`,
      expected: `git ${sub} *`,
    })),
  ),
  gen.constantFrom("typecheck", "build", "lint").map((script) => ({
    command: `npm run ${script}`,
    expected: `npm run ${script} *`,
  })),
  gen.constantFrom("list").map((sub) => ({
    command: `git worktree ${sub}`,
    expected: `git worktree ${sub} *`,
  })),
);

propTest(
  "deriveSafeShellSavePattern returns an arity-scoped pattern for clean workspace-contained commands",
  property(cleanShellCase, ({ command, expected }) => {
    expect(deriveSafeShellSavePattern(command, workspaceRoot)).toBe(expected);
  })
    .example([{ command: "git status", expected: "git status *" }])
    .example([{ command: "npm run typecheck", expected: "npm run typecheck *" }])
    .example([{ command: "cat src/index.ts", expected: "cat *" }]),
);

const workspacePathCase = gen.oneOf(
  safeRelativeArg.map((p) => ({ rawPath: p, expected: false })),
  safeRelativeArg.map((p) => ({ rawPath: path.join(workspaceRoot, p), expected: false })),
  gen.constantFrom("../outside.txt", "../../etc/passwd", "~/secret.txt").map((p) => ({ rawPath: p, expected: true })),
  safeRelativeArg.map((p) => ({ rawPath: path.resolve(workspaceRoot, "..", "other-root", p), expected: true })),
  gen
    .constantFrom(".env", ".git/config", ".ssh/id_rsa", "nested/credentials.json", "infra/prod.tfvars")
    .map((p) => ({ rawPath: p, expected: true })),
);

propTest(
  "isUnsafeWorkspacePath allows safe workspace-contained paths and blocks escapes or sensitive files",
  property(workspacePathCase, ({ rawPath, expected }) => {
    expect(isUnsafeWorkspacePath(rawPath, workspaceRoot)).toBe(expected);
  })
    .example([{ rawPath: "src/index.ts", expected: false }])
    .example([{ rawPath: "../outside.txt", expected: true }])
    .example([{ rawPath: ".git/config", expected: true }])
    .example([{ rawPath: ".env", expected: true }]),
);

// --- Slice B #1: isSensitiveResource detects credential query parameters in any position ---

const sensitiveQueryName = gen.constantFrom(
  "api_key",
  "apikey",
  "access_token",
  "refreshToken",
  "token",
  "secret",
  "client_secret",
  "password",
  "signature",
  "X-Amz-Credential",
);
const benignQueryName = gen.constantFrom("page", "q", "limit", "cursor", "sort", "lang", "monkey");
const queryPosition = gen.constantFrom("first", "second");

const buildQueryUrl = (name: string, position: string, secure = true) =>
  `${secure ? "https" : "http"}://api.example.com/v1/items?${position === "first" ? `${name}=abc123&page=2` : `page=2&${name}=abc123`}`;
const sensitiveQueryUrl = gen.tuple(sensitiveQueryName, queryPosition, gen.bool()).map(([name, position, secure]) => buildQueryUrl(name, position, secure));
const benignQueryUrl = gen.tuple(benignQueryName, queryPosition).map(([name, position]) => buildQueryUrl(name, position));

propTest(
  "isSensitiveResource flags credential query parameters regardless of position in the query string",
  property(sensitiveQueryUrl, (url) => {
    expect(isSensitiveResource(url)).toBe(true);
  })
    .example(["https://api.example.com/data?api_key=sk_123&access_token=abc"])
    .example(["https://api.example.com/data?page=2&access_token=abc"])
    .example(["https://api.example.com/data?token=abc"])
    .example(["https://api.example.com/data?X-Amz-Signature=deadbeef"]),
);

propTest(
  "isSensitiveResource allows ordinary query parameters",
  property(benignQueryUrl, (url) => {
    expect(isSensitiveResource(url)).toBe(false);
  })
    .example(["https://api.example.com/data?page=2&q=bun"])
    .example(["https://api.example.com/data?monkey=banana"]),
);

// --- Slice B #2: scrubSecrets redacts quoted multi-word secret values ---

const secretPhrase = gen
  .tuple(lowerAlnum(3, 6), lowerAlnum(3, 6))
  .map(([first, second]) => `${first} ${second}`);

const quotedSecretCase = gen
  .tuple(
    gen.constantFrom("password", "secret", "token", "api_key", "client_secret"),
    gen.constantFrom('"', "'", "`"),
    secretPhrase,
    gen.constantFrom("json", "assignment", "yaml"),
  )
  .map(([name, quote, phrase, shape]) => {
    const text =
      shape === "json"
        ? `{"${name}": ${quote}${phrase}${quote}}`
        : shape === "assignment"
          ? `${name}=${quote}${phrase}${quote}`
          : `${name}: ${quote}${phrase}${quote},`;
    return { name, phrase, text };
  });

propTest(
  "scrubSecrets redacts the full quoted multi-word secret value",
  property(quotedSecretCase, ({ name, phrase, text }) => {
    const out = scrubSecrets(text);
    expect(out).not.toContain(phrase);
    const residue = out.replaceAll(name, "").replaceAll("[REDACTED]", "");
    for (const word of phrase.split(" ")) {
      expect(residue).not.toContain(word);
    }
    expect(out).toContain(`${name}=[REDACTED]`);
    expect(scrubSecrets(out)).toBe(out);
  })
    .example([{ name: "password", phrase: "my secret pass", text: '{"password": "my secret pass"}' }])
    .example([{ name: "secret", phrase: "two words", text: "secret='two words'" }])
    .example([{ name: "token", phrase: "alpha beta", text: "token: `alpha beta`," }]),
);

// --- Slice B #3: webfetch resolves once and connects to the validated address ---

describe("webfetch pinned transport", () => {
  test("requestPinnedTarget dials the validated address while keeping the Host header and path", async () => {
    const seen: Array<{ host: string | undefined; url: string | undefined }> = [];
    await withLoopbackServer((req, res) => {
      seen.push({ host: req.headers.host, url: req.url });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    }, async (port) => {
      const target = {
        url: new URL(`http://pinned.example:${port}/probe?x=1`),
        hostname: "pinned.example",
        address: "127.0.0.1",
        family: 4 as const,
      };
      const response = await requestPinnedTarget(target, { "User-Agent": "code-test" }, new AbortController().signal);
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString("utf8")).toBe("pinned-ok");
      expect(seen).toEqual([{ host: `pinned.example:${port}`, url: "/probe?x=1" }]);
    });
  });
});

describe("isSensitiveResource URL handling", () => {
  test("decodes encoded http(s) pathnames, falls back on bad escapes, and fails closed on malformed URLs", () => {
    expect(isSensitiveResource("https://example.com/docs/%2eenv")).toBe(true);
    expect(isSensitiveResource("http://example.com/%2essh/%69d_rsa")).toBe(true);
    expect(isSensitiveResource("https://example.com/docs/guide.md")).toBe(false);
    expect(isSensitiveResource("https://example.com/%ZZ/notes.txt")).toBe(false);
    expect(isSensitiveResource("http://[::1")).toBe(true);
    expect(isSensitiveResource("https://exa mple.com/")).toBe(true);
  });

  test("allows non-sensitive shell variable placeholders in the port slot of plain http(s) URLs", () => {
    expect(isSensitiveResource("http://127.0.0.1:$port")).toBe(false);
    expect(isSensitiveResource("http://127.0.0.1:$env:PORT/api/health")).toBe(false);
    expect(isSensitiveResource("http://localhost:${PORT}/status?ok=1")).toBe(false);
    expect(isSensitiveResource("http://127.0.0.1:%PORT%")).toBe(false);
    expect(isSensitiveResource("http://[::1]:$port/health")).toBe(false);
  });

  test("blocks credential, sensitive-variable, sensitive-query, and sensitive-path URLs with port placeholders", () => {
    expect(isSensitiveResource("http://127.0.0.1:$token")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$env:API_KEY")).toBe(true);
    expect(isSensitiveResource("http://user:pass@127.0.0.1:$port")).toBe(true);
    expect(isSensitiveResource("http://$user:$pass@127.0.0.1:$port")).toBe(true);
    expect(isSensitiveResource("http://$host:$port")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$port/.env")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$port/.git/config")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$port?token=abc")).toBe(true);
    expect(isSensitiveResource("http://127.0.0.1:$port?api_key=abc")).toBe(true);
  });

  test("blocks sensitive system paths after collapsing repeated slashes and dot segments", () => {
    for (const resource of ["/etc//shadow", "//etc/passwd", "/etc/./passwd", "/proc//self/environ", "file:///etc//shadow"]) {
      expect(isSensitiveResource(resource)).toBe(true);
      expect(isSensitiveExternalPath(resource)).toBe(true);
    }
  });
});

describe("scrubSecrets guarded stages match the unguarded regex chain", () => {
  const PREFIX_LABELS = ["jwt", "oauth", "refresh", "key", "google", "gh", "gh", "gh", "gh", "gh", "pat", "stripe", "stripe", "npm", "hf", "gl", "aws", "aws", "slack", "slack", "slack", "slack", "slack"];
  const differentialCases: Array<{ text: string; secrets?: string[] }> = [
    { text: "-----BEGIN RSA PRIVATE KEY-----\nMIIsecret1234567890abcdef\n-----END RSA PRIVATE KEY----- tail" },
    { text: "-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----" },
    { text: "see https://user:pass123@example.com/x end" },
    { text: "see https://tok3nValue123@example.com/x end" },
    { text: "https://a.test/?token=abc123456&page=2&sig=xyz789&secret=shh123456&ok=1" },
    { text: "Bearer abcdefghijklmnop" },
    { text: "Authorization: Bearer abcdefghijklmnop" },
    { text: "proxy-authorization: Basic abcdef123456" },
    { text: "x-api-key: abcdef123456789" },
    { text: "Cookie: session=abc123456789" },
    { text: "Set-Cookie: sid=abc123456789; HttpOnly" },
    ...prefixPayloads.map((payload, index) => ({ text: `${PREFIX_LABELS[index]!} ${payload} end` })),
    { text: "password=hunter2secret end" },
    { text: "passwd=hunter2secret end" },
    { text: "pwd=hunter2secret end" },
    { text: "token: abc123secret end" },
    { text: "secret=abc123secret end" },
    { text: 'api_key="quoted secret value" end' },
    { text: "apikey=abc123secret end" },
    { text: "access_key=abc123secret end" },
    { text: "private_key=abc123secret end" },
    { text: "client_secret: xyzsecret123 end" },
    ...["KEY", "TOKEN", "SECRET", "PASSWORD"].map((name) => ({ text: `MY_${name}=topsecretvalue end` })),
    ...["BEARER", "BeArEr"].map((word) => ({ text: `${word} abcdefghijklmnop` })),
    { text: "AUTHORIZATION: abcdef123456789" },
    { text: "PrOxY-AuThOrIzAtIoN: abcdef123456789" },
    { text: "X-API-KEY: abcdef123456789" },
    { text: "COOKIE: session=abc123456789" },
    { text: "SeT-CoOkIe: sid=abc123456789" },
    { text: "PaSsWoRd=hunter2secret end" },
    { text: "API_KEY=abc123secret end" },
    { text: "my_secret=topsecretvalue end" },
    { text: "My_SeCrEt=topsecretvalue end" },
    { text: "Token: abc123secret end" },
    { text: '{"password": "my secret pass"}' },
    { text: "secret='two words'" },
    { text: "token: `alpha beta`," },
    { text: "leak literal-secret-value here", secrets: ["literal-secret-value"] },
    { text: "aaa bbb aaa", secrets: ["aaa", "bbb"] },
  ];

  test("guarded scrubSecrets equals the unguarded chain across all secret families", () => {
    for (const { text, secrets } of differentialCases) {
      expect(scrubSecrets(text, secrets)).toBe(referenceScrubSecrets(text, secrets));
    }
  });

  test("guarded scrubSecrets equals the unguarded chain on chained replacements", () => {
    const chained: Array<{ text: string; secrets?: string[] }> = [
      { text: "https://user:pass@example.com/ Bearer abcdefghijklmnop", secrets: ["://user:pass@"] },
      { text: "-----BEGIN PRIVATE KEY-----\nbodysecret123456\n-----END PRIVATE KEY-----", secrets: ["-----BEGIN PRIVATE KEY-----"] },
      { text: "-----BEGIN PRIVATE KEY-----\nbodysecret123456\n-----END PRIVATE KEY-----", secrets: ["-----"] },
      { text: "Bearer abcdefghijklmnop Authorization: abcdefghijklmnop", secrets: ["Bearer abcdefghijklmnop"] },
      { text: "jwt " + prefixPayloads[0]!, secrets: ["eyJ"] },
      { text: "password=hunter2secret token=abc123secret", secrets: ["password="] },
      { text: "https://e.com/?token=abc123456&page=2", secrets: ["?"] },
      { text: "https://e.com/?page=2&token=abc123456", secrets: ["&"] },
      { text: "Authorization: Bearer abcdefghijklmnop" },
      { text: "Bearer token=abc123456789 password=hunter2secret" },
      { text: "https://user:pass@example.com/?token=abc123456 Bearer abcdefghijklmnop" },
      { text: `${prefixPayloads[3]!} and literal123456`, secrets: ["literal123456"] },
    ];
    for (const { text, secrets } of chained) {
      expect(scrubSecrets(text, secrets)).toBe(referenceScrubSecrets(text, secrets));
    }
  });

  test("guarded scrubSecrets equals the unguarded chain and leaves clean text unchanged", () => {
    const clean = [
      "hello world, no secrets here.",
      "https://example.com/path?page=2&other=value",
      "user@example.com sent a message",
      "monkey=banana key=value auth=true",
      "----- not a pem block -----",
      "sk- short AIza123 xoxb-12",
      "Bearer",
      "password and token are words without assignment",
      "a".repeat(5_000),
    ];
    for (const text of clean) {
      expect(scrubSecrets(text)).toBe(text);
      expect(scrubSecrets(text)).toBe(referenceScrubSecrets(text));
    }
    const nearMiss = ["Bearer appears as a word", "-----".repeat(100), "https://" + "a".repeat(5_000)];
    for (const text of nearMiss) {
      expect(scrubSecrets(text)).toBe(referenceScrubSecrets(text));
    }
  });

  test("guarded scrubSecrets equals the unguarded chain on pathological long-token and URL inputs", () => {
    const cases = [
      "a".repeat(20_000),
      "sk-" + "a".repeat(10_000),
      "AIza" + "a".repeat(10_000),
      "https://" + "u".repeat(5_000) + ":" + "p".repeat(5_000) + "@example.com/" + "x".repeat(5_000),
      "https://" + "a".repeat(10_000),
      "Bearer " + "t".repeat(10_000),
      "eyJ" + "a".repeat(5_000) + "." + "b".repeat(5_000) + "." + "c".repeat(5_000),
      "https://e.com/?token=" + "v".repeat(10_000),
      "-----BEGIN PRIVATE KEY-----\n" + "b".repeat(10_000) + "\n-----END PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\n" + "b".repeat(20_000) + "\n-----END PRIVATE KEY-----",
      "-----".repeat(2_000),
      "ghp_" + "g".repeat(10_000) + " password=" + "h".repeat(10_000),
    ];
    for (const text of cases) {
      expect(scrubSecrets(text)).toBe(referenceScrubSecrets(text));
    }
  });

  const differentialCase = gen
    .tuple(token, caseMode, caseMask, gen.int({ min: 0, max: 5 }))
    .map(([value, mode, mask, form]) => {
      const texts = [
        `${applyCase("Bearer", mode, mask)} ${value}`,
        `${applyCase("Authorization", mode, mask)}: ${value}`,
        `${applyCase("X-Api-Key", mode, mask)}: ${value}`,
        `${applyCase("password", mode, mask)}=${value}`,
        `${applyCase("MY_SECRET", mode, mask)}: ${value}`,
        `https://user:${value}@example.com/?token=${value}&page=2`,
      ];
      return texts[form] ?? texts[0]!;
    });

  propTest(
    "guarded scrubSecrets matches the unguarded chain on generated case variants",
    property(differentialCase, (text) => {
      expect(scrubSecrets(text)).toBe(referenceScrubSecrets(text));
    }),
  );

  test("redacts hyphenated credential key-value names on short and long strings", () => {
    for (const name of ["api-key", "x-api-key", "access-key", "private-key", "client-secret", "X-API-KEY", "MY-SECRET", "MY-TOKEN", "MY-KEY"]) {
      const text = `${name}=hyphensecretvalue123 end`;
      const out = scrubSecrets(text);
      expect(out).toBe(`${name}=[REDACTED] end`);
      expect(out).toBe(referenceScrubSecrets(text));
      expect(mightContainSecret(text)).toBe(true);
    }
    const longText = `${LONG_PAD} x-api-key=hyphensecretvalue123 tail`;
    expect(scrubSecrets(longText)).toBe(referenceScrubSecrets(longText));
    expect(scrubSecrets(longText)).toContain("x-api-key=[REDACTED]");
  });
});

test("isSensitiveRelativePath checks single-dot extensions accurately", () => {
  const exts = [".jks", ".kdbx", ".key", ".keystore", ".mobileconfig", ".ovpn", ".p12", ".p8", ".pem", ".pfx", ".ppk", ".tfvars"];
  for (const ext of exts) {
    expect(isSensitiveRelativePath(`certs/item${ext}`)).toBe(true);
    expect(isSensitiveRelativePath(`certs/archive.tar${ext}`)).toBe(true);
    expect(isSensitiveRelativePath(ext)).toBe(true);
    expect(isSensitiveRelativePath(`certs/item${ext}.bak`)).toBe(false);
    expect(isSensitiveRelativePath(`certs/${ext.slice(1)}`)).toBe(false);
  }
});

describe("isSensitiveRelativePath segment-boundary scanner parity", () => {
  const REF_ENV_TEMPLATE_BASENAMES = new Set([".env.example", ".env.sample", ".env.template"]);
  const REF_SENSITIVE_DIRECTORIES = new Set([".agy", ".antigravity", ".aws", ".azure", ".docker", ".gemini", ".gnupg", ".kube", ".secrets", ".ssh", "credentials", "credential", "secrets", "gcloud"]);
  const REF_SENSITIVE_BASENAMES = new Set([
    ".env", ".envrc", ".git-credentials", ".htpasswd", ".my.cnf", ".netrc", ".npmrc", ".pgpass", ".pypirc", ".vault-token",
    "application_default_credentials.json", "auth.json", "credentials", "credentials.json", "id_dsa", "id_ecdsa",
    "id_ed25519", "id_rsa", "known_hosts", "ntuser.dat", "oauth_creds.json", "secrets.json", "service-account.json", "service_account.json",
  ]);
  const REF_SENSITIVE_EXTENSIONS = new Set([".jks", ".kdbx", ".key", ".keystore", ".mobileconfig", ".ovpn", ".p12", ".p8", ".pem", ".pfx", ".ppk", ".tfvars"]);

  function referenceIsSensitiveRelativePath(relativePath: unknown, options: Record<string, any> = {}): boolean {
    let norm = String(relativePath ?? "").replaceAll("\\", "/");
    if (options.allowDrivePrefix === true) norm = norm.replace(/^\/?[a-z]:\//i, "");
    const segments = norm.toLowerCase().split("/").filter(Boolean);
    if (segments.length === 0) return false;
    const hasTraversal = segments.includes("..");
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (options.blockColonSegments === true && seg.includes(":")) return true;
      for (const part of seg.includes(":") ? seg.split(":").filter(Boolean) : [seg]) {
        const s = part.replace(/[. ]+$/, "");
        if (s === ".gemini" && !hasTraversal && segments[i + 1] === "config" && segments[i + 2] === "skills") continue;
        if (REF_SENSITIVE_DIRECTORIES.has(s) || (options.blockGitDir && s === ".git")) return true;
        if ((s === ".env" || s.startsWith(".env.")) && !REF_ENV_TEMPLATE_BASENAMES.has(s)) return true;
        if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(s)) return true;
      }
    }
    const last = segments[segments.length - 1]!;
    for (const part of last.includes(":") ? last.split(":").filter(Boolean) : [last]) {
      const base = part.replace(/[. ]+$/, "");
      const dot = base.lastIndexOf(".");
      if (
        REF_SENSITIVE_BASENAMES.has(base) ||
        /^terraform\.tfstate(?:\.|$)/i.test(base) ||
        /^(?:service[-_]?account|token).+\.json$/i.test(base) ||
        base === "token.json" ||
        (dot >= 0 && REF_SENSITIVE_EXTENSIONS.has(base.slice(dot)))
      ) {
        return true;
      }
    }
    return false;
  }

  const optionVariants: Array<Record<string, any>> = [
    {},
    { allowDrivePrefix: true },
    { blockGitDir: true },
    { blockColonSegments: true },
    { allowDrivePrefix: true, blockGitDir: true, blockColonSegments: true },
    { allowDrivePrefix: false, blockGitDir: "truthy", blockColonSegments: false },
  ];

  type ParityCase = [unknown, Record<string, any>, boolean];
  const asCases = (inputs: unknown[], expected: boolean): ParityCase[] =>
    inputs.map((input): ParityCase => [input, {}, expected]);
  const parityCases: ParityCase[] = [
    ...asCases([
      "SRC\\Nested\\ID_RSA", "REPO\\SECRETS\\file.txt", ".env", "config/.env.local", "config/.env.production",
      "config/.env.example.bak", "config/.envrc", ".env.", ".env . ", ".ssh. /config", "certs/key.pem. ",
      "HEAD:.env", ".env::$DATA", "foo:token.json", "foo:key.pem", "foo:bar:key.pem",
      ".gemini/config/skills/../../settings.json", "../.gemini/config/skills/my-skill/SKILL.md",
      ".gemini/../config/skills/x", ".gemini/config/../skills/x", ".gemini/config/skills/../x",
      ".gemini/.. /config/skills/x", ".gemini/config/skillsx/x", ".gemini/config/x/skills",
      ".gemini/config/skills/.env", "config/serviceaccount-prod.json", "config/service-account.json",
      "config/service_account.json", "config/serviceaccount1.json", "config/token.json", "config/tokendata.json",
      "infra/terraform.tfstate", "infra/terraform.tfstate.backup", "infra/terraform.tfstate.", "keys/id_rsa",
      "keys/id_ed25519.pub", "keys/id_ecdsa.pub.old", "keys/id_dsa.txt", "keys/ID_RSA", "src/credentials/file.txt",
      "a/b/.aws/credentials", "a/b/secrets/c.txt", "a/b/gcloud/config", "a/b/.kube/config", ["a/.env"],
      "İ/.env", "ΟΣ/.ENV", "K/.env",
    ], true),
    ...asCases([
      "Repo\\.GEMINI\\CONFIG\\SKILLS\\MySkill\\SKILL.md", "config/.env.example", "config/.env.sample",
      "config/.env.template", "config/.ENV.EXAMPLE", ".env\t", ".env.example.",
      ".gemini. /config/skills/a/SKILL.md", "notes.txt:Zone.Identifier", "src/file.txt::$DATA",
      ".gemini:foo/config/skills/x", "foo:.gemini/config/skills/x", "foo:bar:baz.txt", ":::",
      ".gemini/config/skills/my-skill/SKILL.md", "foo/.gemini/config/skills/x", ".gemini/config/skills",
      ".gemini//config//skills//x", ".gemini\\config\\skills\\x", "config/serviceaccount.json",
      "config/token.json.bak", "infra/terraform.tfstatex", "keys/id_rsax", "keys/my_id_rsa", "a/b/git/config",
      "", "///", "\\\\", null, undefined, 42, false, [], ["a", ".env"],
    ], false),
    ["C:\\repo\\src\\index.ts", { allowDrivePrefix: true }, false],
    ["C:\\repo\\src\\index.ts", { allowDrivePrefix: true, blockColonSegments: true }, false],
    ["C:\\repo\\src\\index.ts", { blockColonSegments: true }, true],
    ["/C:/repo/src/index.ts", { allowDrivePrefix: true }, false],
    ["\\D:\\work\\.env", { allowDrivePrefix: true }, true],
    ["C:\\repo\\.ssh\\id_rsa", { allowDrivePrefix: true }, true],
    ["C:relative\\.env", { allowDrivePrefix: true }, true],
    ["//C:/repo/src/index.ts", { allowDrivePrefix: true, blockColonSegments: true }, true],
    ["1:/repo/src/index.ts", { allowDrivePrefix: true }, false],
    ["notes.txt:Zone.Identifier", { blockColonSegments: true }, true],
    ["src/file.txt::$DATA", { blockColonSegments: true }, true],
    ["HEAD:.env", { blockColonSegments: true }, true],
    [".gemini:foo/config/skills/x", { blockColonSegments: true }, true],
    ["foo:.gemini/config/skills/x", { blockColonSegments: true }, true],
    [":::", { blockColonSegments: true }, true],
    [".gemini/config/skills/.git/config", { blockGitDir: true }, true],
    [".gemini/config/skills/.git/config", { blockGitDir: false }, false],
    ["a/b/.git/config", { blockGitDir: true }, true],
    ["a/b/.git/config", { blockGitDir: false }, false],
    [null, { allowDrivePrefix: true }, false],
  ];

  test("matches the original implementation on explicit edge cases", () => {
    for (const [input, options, expected] of parityCases) {
      expect(referenceIsSensitiveRelativePath(input, options)).toBe(expected);
      expect(isSensitiveRelativePath(input, options)).toBe(expected);
    }
  });

  test("matches the original implementation across generated path shapes and option combinations", () => {
    const pieces = [
      "a", "src", "File", ".env", ".env.local", ".env.example", ".ssh", ".gemini", ".git", "config", "skills",
      "CONFIG", "SKILLS", "..", ".", " ", ":", "::", ".gemini.", ".gemini ", "id_rsa", "id_ed25519.pub",
      "serviceaccount.json", "serviceaccount-prod.json", "terraform.tfstate", "terraform.tfstate.backup", "token.json",
      "x.pem", "İ", "ΟΣ", "K", "é", "/", "\\", "//", "C:", "C:/", "/C:/", "Z:\\", "foo", "bar.json", "credentials", "secrets",
    ];
    let state = 0x12345678;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };
    for (let index = 0; index < 2_000; index += 1) {
      let candidate = "";
      const pieceCount = next() % 9;
      for (let piece = 0; piece < pieceCount; piece += 1) candidate += pieces[next() % pieces.length]!;
      for (const options of optionVariants) {
        expect(isSensitiveRelativePath(candidate, options)).toBe(referenceIsSensitiveRelativePath(candidate, options));
      }
    }
  });
});

test("mightContainSecret matches benign text as false and secret triggers as true", () => {
  expect(mightContainSecret("")).toBe(false);
  expect(mightContainSecret("plain line one\nplain line two\n| a | b |\n| ----- | ----- |")).toBe(false);
  const triggers = [
    "-----BEGIN RSA PRIVATE KEY-----\nbody\n-----END RSA PRIVATE KEY-----",
    "https://user:pass@example.com/path",
    "https://example.com/?page=2",
    "https://example.com/a&b=1",
    "Bearer tok123",
    "Authorization: value",
    "X-Api-Key: value",
    "password=value",
    "MY_TOKEN: value",
    "eyJabcdefghijk.lmnopqrstu.vwxyz01234",
    "ya29.abcdefghijk",
    "1//abcdefghijk",
    "sk-abcdefghijk",
    "AIza123456",
    "ghp_123456",
    "github_pat_1234567890123456789012",
    "sk_live_1234567890",
    "npm_1234567890123456",
    "glpat-1234567890123456",
    "AKIA0123456789ABCDEF",
    "xoxb-1234",
  ];
  for (const sample of triggers) {
    expect(mightContainSecret(sample)).toBe(true);
  }
});

describe("scrubSecrets and mightContainSecret differential parity", () => {
  const longPad = "lorem ipsum dolor sit amet ".repeat(12);

  test("every scrubbed secret family is detected by mightContainSecret", () => {
    const cases: string[] = [
      ...prefixPayloads.map((payload) => `leak ${payload} end`),
      "-----BEGIN PRIVATE KEY-----\npembodysecret123456\n-----END PRIVATE KEY-----",
      "https://user:pass123@example.com/x",
      "https://tokenvalue123@example.com/x",
      "https://api.example.com/search?token=abc",
      "https://api.example.com/search?page=2&api_key=xyz",
      "?clientSecret=shh",
      "?x-api-key=abc",
      "Bearer abcdefghijklmnop",
      "Authorization: Basic abcdefghijklmnop",
      "proxy-authorization: Basic abcdefghijklmnop",
      "x-api-key: abcdefghijklmnop",
      "Cookie: session=abcdefghijklmnop",
      "Set-Cookie: sid=abcdefghijklmnop",
      ...[
        "aUtHoRiZaTiOn: abcdefghijklmnop", "PrOxY-AuThOrIzAtIoN: abcdefghijklmnop", "X-ApI-KeY: abcdefghijklmnop",
        "CoOkIe: session=abcdefghijklmnop", "SeT-CoOkIe: sid=abcdefghijklmnop", "PaSsWoRd=hunter2secret",
        "ToKeN=abc123secret", "SeCrEt=abc123secret", "My_KeY=topsecretvalue", "My_ToKeN=topsecretvalue",
        "My_SeCrEt=topsecretvalue", "My_PaSsWoRd=topsecretvalue", "API_KEY=abc123secret",
      ].map((s) => `${longPad} ${s}`),
    ];
    for (const text of cases) {
      expect(scrubSecrets(text)).not.toBe(text);
      expect(mightContainSecret(text)).toBe(true);
    }
  });

  test("non-secret TypeScript and JavaScript syntax is not flagged while real secrets are", () => {
    const cleanCode = [
      'const pick = (value?: string): string => (value && value.trim() ? value : "https://example.com/docs");',
      'const label = user?.profile?.name ?? "anonymous";',
      'if (ready && enabled) load("https://api.example.com/v1/items");',
      'const fn = async (url?: string) => (url && url.startsWith("https://") ? url : "");',
    ];
    for (const text of cleanCode) {
      expect(scrubSecrets(text)).toBe(text);
      expect(mightContainSecret(text)).toBe(false);
    }
    expect(mightContainSecret("https://example.com/search?token=abc")).toBe(true);
    expect(mightContainSecret("?token=abc")).toBe(true);
    expect(mightContainSecret("https://user:pass@host/path")).toBe(true);
  });
});

test("utf8SafePrefixEnd never splits multi-byte UTF-8 sequences", () => {
  expect(utf8SafePrefixEnd(Buffer.from(""), 10)).toBe(0);
  const hello = Buffer.from("hello");
  expect(utf8SafePrefixEnd(hello, 0)).toBe(0);
  expect(utf8SafePrefixEnd(hello, -5)).toBe(0);
  expect(utf8SafePrefixEnd(hello, 10)).toBe(5);
  // "a" (1 byte) + "é" (2 bytes) + "中" (3 bytes) + "😀" (4 bytes) = 10 bytes
  const buf = Buffer.from("aé中😀", "utf8");
  expect(buf.byteLength).toBe(10);
  for (const [offset, expected] of [[1, 1], [2, 1], [3, 3], [4, 3], [5, 3], [6, 6], [7, 6], [8, 6], [9, 6], [10, 10]]) expect(utf8SafePrefixEnd(buf, offset)).toBe(expected);
});

test("utf8SafeSuffixStart never splits multi-byte UTF-8 sequences", () => {
  expect(utf8SafeSuffixStart(Buffer.from(""), 10)).toBe(0);
  const hello = Buffer.from("hello");
  expect(utf8SafeSuffixStart(hello, 0)).toBe(5);
  expect(utf8SafeSuffixStart(hello, -5)).toBe(5);
  expect(utf8SafeSuffixStart(hello, 10)).toBe(0);
  // "a" (1 byte) + "é" (2 bytes) + "中" (3 bytes) + "😀" (4 bytes) = 10 bytes
  const buf = Buffer.from("aé中😀", "utf8");
  expect(buf.byteLength).toBe(10);
  for (const [offset, expected] of [[1, 10], [2, 10], [3, 10], [4, 6], [5, 6], [6, 6], [7, 3], [8, 3], [9, 1], [10, 0]]) expect(utf8SafeSuffixStart(buf, offset)).toBe(expected);
});

test("scrubDeepValue recursively scrubs strings, arrays, and object keys and values", () => {
  const secret = "tok_deep_secret_123";
  const input = {
    [`key_${secret}`]: `val_${secret}`,
    nested: [
      `Bearer ${secret}`,
      { deep: `https://user:${secret}@example.com/p`, count: 42, ok: true, empty: null },
    ],
  };
  const out = scrubDeepValue(input, [secret]) as Record<string, any>;
  expect(out["key_[REDACTED]"]).toBe("val_[REDACTED]");
  expect(out.nested).toEqual([
    "Bearer [REDACTED]",
    { deep: "https://[REDACTED]:[REDACTED]@example.com/p", count: 42, ok: true, empty: null },
  ]);
  expect(scrubDeepValue("plain", [secret])).toBe("plain");
  expect(scrubDeepValue(123, [secret])).toBe(123);
  expect(scrubDeepValue(null, [secret])).toBeNull();
  expect(scrubDeepValue(undefined, [secret])).toBeUndefined();
});

test("scrubSecrets covers every AUTH_HEADER_TRIGGER_RE branch on short and long strings", () => {
  const headers = ["Authorization", "Proxy-Authorization", "X-Api-Key", "Cookie", "Set-Cookie", "AUTHORIZATION", "x-api-key", "COOKIE"];
  for (const header of headers) {
    const payload = "authpayload123456";
    expectScrubCoverage(`${header}: ${payload}`, `${LONG_PAD} ${header}: ${payload} tail`, payload);
  }
});

test("scrubSecrets covers every KEY_VALUE_TRIGGER_RE branch on short and long strings", () => {
  const names = [
    "password", "passwd", "pwd", "token", "secret", "api_key", "apikey", "access_key", "private_key", "client_secret",
    "MY_KEY", "MY_TOKEN", "MY_SECRET", "MY_PASSWORD", "DATABASE_PASSWORD", "MY_CUSTOM_TOKEN",
  ];
  for (const name of names) {
    const payload = "keyvaluepayload987";
    expectScrubCoverage(`${name}=${payload} end`, `${LONG_PAD} ${name}=${payload} tail`, payload);
  }
  const cleanLong = "alpha: beta = gamma, delta: epsilon = zeta. ".repeat(20);
  expect(cleanLong.length).toBeGreaterThan(512);
  expect(scrubSecrets(cleanLong)).toBe(cleanLong);
});

test("scrubDeepValue preserves __proto__ as an own property without prototype pollution", () => {
  const secret = "proto_secret_999";
  const input = JSON.parse(`{"__proto__": {"polluted": "yes"}, "nested": {"password": "val_${secret}"}, "arr": ["${secret}"]}`) as Record<string, any>;
  const out = scrubDeepValue(input, [secret]) as Record<string, any>;
  expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
  expect(out["__proto__"]).toEqual({ polluted: "yes" });
  expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  expect((Object.prototype as Record<string, unknown>)["polluted"]).toBeUndefined();
  expect(out.nested).toEqual({ password: "val_[REDACTED]" });
  expect(out.arr).toEqual(["[REDACTED]"]);
});

test("scrubDeepValue fast path preserves __proto__, constructor, and prototype keys without pollution", () => {
  const secret = "fastpath_secret_456";
  const input = JSON.parse(
    `{"__proto__": {"polluted": "yes", "leak": "val_${secret}"}, "constructor": {"prototype": {"polluted": "ctor"}}, "prototype": ["${secret}", {"__proto__": "nested_${secret}"}], "__proto__${secret}": "near_${secret}", "nested": [{"constructor": "${secret}"}, "plain"]}`,
  ) as Record<string, any>;
  const out = scrubDeepValue(input, [secret]) as Record<string, any>;
  expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
  expect(Object.getOwnPropertyDescriptor(out, "__proto__")).toMatchObject({ enumerable: true, writable: true, configurable: true });
  expect(out["__proto__"]).toEqual({ polluted: "yes", leak: "val_[REDACTED]" });
  expect(Object.prototype.hasOwnProperty.call(out, "constructor")).toBe(true);
  expect(out["constructor"]).toEqual({ prototype: { polluted: "ctor" } });
  expect(Object.getPrototypeOf(out["constructor"])).toBe(Object.prototype);
  expect(out["prototype"]).toEqual(["[REDACTED]", JSON.parse('{"__proto__": "nested_[REDACTED]"}')]);
  expect(Object.getPrototypeOf(out["prototype"][1])).toBe(Object.prototype);
  expect(Object.prototype.hasOwnProperty.call(out["prototype"][1], "__proto__")).toBe(true);
  // A raw key differing from "__proto__" scrubs to "__proto__[REDACTED]": every scrub replacement inserts
  // "[REDACTED]", so no differing raw key collapses to exactly "__proto__". The fast path keys on the
  // scrubbed key, so this near-miss takes plain assignment and must stay an ordinary own property.
  expect(Object.prototype.hasOwnProperty.call(out, "__proto__[REDACTED]")).toBe(true);
  expect(out["__proto__[REDACTED]"]).toBe("near_[REDACTED]");
  expect(out.nested).toEqual([{ constructor: "[REDACTED]" }, "plain"]);
  expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  expect((Object.prototype as Record<string, unknown>)["polluted"]).toBeUndefined();
  expect(JSON.stringify(out)).toBe(
    '{"__proto__":{"polluted":"yes","leak":"val_[REDACTED]"},"constructor":{"prototype":{"polluted":"ctor"}},"prototype":["[REDACTED]",{"__proto__":"nested_[REDACTED]"}],"__proto__[REDACTED]":"near_[REDACTED]","nested":[{"constructor":"[REDACTED]"},"plain"]}',
  );
  const literalProto = scrubDeepValue(JSON.parse('{"__proto__": 7}') as Record<string, any>, [secret]) as Record<string, any>;
  expect(Object.getPrototypeOf(literalProto)).toBe(Object.prototype);
  expect(Object.prototype.hasOwnProperty.call(literalProto, "__proto__")).toBe(true);
  expect(literalProto["__proto__"]).toBe(7);
});

test("scrubDeepValue scrubs nested secrets with Set and one-shot iterable secrets", () => {
  const secret = "iterable_secret_777";
  const withSet = scrubDeepValue({ a: [secret, { b: `x_${secret}` }] }, new Set([secret])) as Record<string, any>;
  expect(withSet.a[0]).toBe("[REDACTED]");
  expect(withSet.a[1].b).toBe("x_[REDACTED]");
  function* secretGen(): Generator<string> {
    yield secret;
  }
  const withIterable = scrubDeepValue({ a: secret, deep: { b: [secret] } }, secretGen()) as Record<string, any>;
  expect(withIterable.a).toBe("[REDACTED]");
  expect(withIterable.deep.b).toEqual(["[REDACTED]"]);
});

describe("scrubSecrets URL precheck and SECRET_PREFIX_RE gate equivalence", () => {
  test("leaves URLs with unrelated @ text byte-identical", () => {
    const clean = [
      "see https://example.com/path @param name and user@example.com end",
      "/** @param {string} name see https://example.com/docs */",
      "https://example.com/path@segment and mailto:user@example.com",
      "https://example.com/?q=a@b&page=2",
      "https://example.com/a/b?x=1 @param value",
    ];
    for (const text of clean) {
      expect(scrubSecrets(text)).toBe(text);
    }
  });

  test("still redacts URL userinfo with and without passwords", () => {
    expect(scrubSecrets("https://user:pass@example.com/path")).toBe("https://[REDACTED]:[REDACTED]@example.com/path");
    expect(scrubSecrets("https://tok3nValue123@example.com/path")).toBe("https://[REDACTED]@example.com/path");
    expect(scrubSecrets("http://user@example.com/")).toBe("http://[REDACTED]@example.com/");
    expect(scrubSecrets("HTTPS://USER:PASS@EXAMPLE.COM/p")).toBe("HTTPS://[REDACTED]:[REDACTED]@EXAMPLE.COM/p");
    expect(scrubSecrets("https://user:p:a:ss@example.com/")).toBe("https://[REDACTED]:[REDACTED]@example.com/");
    expect(scrubSecrets("prefix https://user:pass@example.com/?token=abc123456 suffix")).toBe(
      "prefix https://[REDACTED]:[REDACTED]@example.com/?token=[REDACTED] suffix",
    );
  });

  test("redacts a payload for every SECRET_PREFIXES family and leaves too-short near misses unchanged", () => {
    for (const payload of prefixPayloads) {
      const text = `leak ${payload} end`;
      const out = scrubSecrets(text);
      expect(out).not.toContain(payload);
      expect(out).toContain("[REDACTED]");
      expect(scrubSecrets(out)).toBe(out);
    }
    const nearMisses = ["sk-short", "AIza123", "ghp_12345", "AKIA123", "xoxb-12", "ya29.short", "npm_short"];
    for (const text of nearMisses) {
      expect(scrubSecrets(text)).toBe(text);
    }
  });

  test("redacts PEM blocks, Bearer tokens, and sensitive query parameters under the new gates", () => {
    expect(scrubSecrets("-----BEGIN PRIVATE KEY-----\npembodysecret123456\n-----END PRIVATE KEY-----")).toBe("[REDACTED]");
    expect(scrubSecrets("Bearer abcdefghijklmnop")).toBe("Bearer [REDACTED]");
    expect(scrubSecrets("https://api.example.com/v1?key=SECRETVALUE&jwt=JWTVALUE&page=2")).toBe(
      "https://api.example.com/v1?key=[REDACTED]&jwt=[REDACTED]&page=2",
    );
  });

  test("scrubDeepValue keeps clean URL plus @ text identical and redacts credential URLs", () => {
    const input = {
      clean: "see https://example.com/@param and user@example.com",
      nested: [{ cred: "https://user:pass@example.com/p?token=abc123456" }],
      "https://user:pass@example.com/key": "value",
    };
    const out = scrubDeepValue(input) as Record<string, any>;
    expect(out.clean).toBe(input.clean);
    expect(out.nested).toEqual([{ cred: "https://[REDACTED]:[REDACTED]@example.com/p?token=[REDACTED]" }]);
    expect(out["https://[REDACTED]:[REDACTED]@example.com/key"]).toBe("value");
  });
});

describe("scrubSecrets query parameter scanner parity", () => {
  function expectScrubParity(cases: ReadonlyArray<readonly [string, string]>): void {
    for (const [input, expected] of cases) {
      expect(scrubSecrets(input)).toBe(expected);
      expect(scrubSecrets(input)).toBe(referenceScrubSecrets(input));
    }
  }

  test("redacts sensitive camelCase, dotted, hyphenated, and underscored query names", () => {
    expectScrubParity([
      ["?accessToken=abc", "?accessToken=[REDACTED]"],
      ["?apiKey=abc", "?apiKey=[REDACTED]"],
      ["?clientSecret=abc", "?clientSecret=[REDACTED]"],
      ["?authCode=abc", "?authCode=[REDACTED]"],
      ["?auth.token=abc", "?auth.token=[REDACTED]"],
      ["?x-api-key=abc", "?x-api-key=[REDACTED]"],
      ["?user_password=abc", "?user_password=[REDACTED]"],
      ["&token=a=b", "&token=[REDACTED]"],
    ]);
  });

  test("decodes percent-encoded sensitive query parameter names and matches the reference scanner", () => {
    expectScrubParity([
      ["?%74oken=supersecret", "?%74oken=[REDACTED]"],
      ["?api%5Fkey=secret", "?api%5Fkey=[REDACTED]"],
      ["?api%2Dkey=secret&page=2", "?api%2Dkey=[REDACTED]&page=2"],
      ["?%ZZtoken=abc", "?%ZZtoken=abc"],
      ["?page=%74oken", "?page=%74oken"],
    ]);
    expect(mightContainSecret("?%74oken=supersecret")).toBe(true);
    expect(mightContainSecret("?api%5Fkey=secret")).toBe(true);
  });

  test("leaves non-sensitive query parameters unchanged", () => {
    expectScrubParity([
      ["?page=1&sort=asc&q=hello", "?page=1&sort=asc&q=hello"],
      ["https://example.com/path?page=2&cursor=abc&monkey=banana", "https://example.com/path?page=2&cursor=abc&monkey=banana"],
      ["?page=a?sig=abc", "?page=a?sig=abc"],
      ["?page=a&sign=abc", "?page=a&sign=abc"],
    ]);
  });

  test("handles empty values, fragments, quote boundaries, Unicode whitespace, and repeated separators", () => {
    expectScrubParity([
      ["?sig=&next=1", "?sig=&next=1"],
      ["?token=&next=1", "?token=[REDACTED]"],
      ["?token=abc#frag", "?token=[REDACTED]#frag"],
      ['"?token=abc"', '"?token=[REDACTED]"'],
      ["'?token=abc'", "'?token=[REDACTED]'"],
      ["?token=abc\u00a0tail", "?token=[REDACTED]\u00a0tail"],
      ["?token=abc\u2028tail", "?token=[REDACTED]\u2028tail"],
      ["?token=abc\ttail", "?token=[REDACTED]\ttail"],
      ["??token=abc&&key=def", "??token=[REDACTED]&&key=[REDACTED]"],
      ["?foo?token=abc", "?foo?token=[REDACTED]"],
      ["?=abc&token=xyz", "?=abc&token=[REDACTED]"],
      ["?token", "?token"],
    ]);
  });

  test("matches the reference regex semantics on deterministic fuzz inputs", () => {
    const pieces = ["?", "&", "=", "a", "K", "0", ".", "-", "_", "#", '"', "'", " ", "\t", "\n", "\u00a0", "\u2028", "\ufeff", "token", "key", "sig", "Api", "secret", "page", "??", "&&", "=="];
    let state = 0x9e3779b9;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };
    for (let index = 0; index < 500; index += 1) {
      let text = "";
      const length = 1 + (next() % 24);
      for (let part = 0; part < length; part += 1) text += pieces[next() % pieces.length]!;
      expect(scrubSecrets(text)).toBe(referenceScrubSecrets(text));
    }
  });

  test("matches reference on query separator, terminator, and camelCase edge cases", () => {
    expectScrubParity([
      ["??token=abc&&key=def&page=1&sig=xyz", "??token=[REDACTED]&&key=[REDACTED]&page=1&sig=[REDACTED]"],
      ["?foo?token=abc&key=def", "?foo?token=[REDACTED]&key=[REDACTED]"],
      ["?token=a=b&key=c?d", "?token=[REDACTED]&key=[REDACTED]"],
      ["?token=abc#frag&key=def", "?token=[REDACTED]#frag&key=[REDACTED]"],
      ["?token=abc\ttail&key=def", "?token=[REDACTED]\ttail&key=[REDACTED]"],
      ["?token=abc\ntail&key=def", "?token=[REDACTED]\ntail&key=[REDACTED]"],
      ["?token=abc\u00a0tail&key=def", "?token=[REDACTED]\u00a0tail&key=[REDACTED]"],
      ["?token=abc\u2028tail&key=def", "?token=[REDACTED]\u2028tail&key=[REDACTED]"],
      ["?token=abc tail", "?token=[REDACTED] tail"],
      ['?token="abc"&key=def', "?token=[REDACTED]&key=[REDACTED]"],
      ["?token=&key=def", "?token=[REDACTED]"],
      ["?accessToken=abc&refreshToken=xyz", "?accessToken=[REDACTED]&refreshToken=[REDACTED]"],
      ["?clientSecret=shh&apiKey=123&page=2", "?clientSecret=[REDACTED]&apiKey=[REDACTED]&page=2"],
      ["?authToken=aaa&user_password=bbb", "?authToken=[REDACTED]&user_password=[REDACTED]"],
      ["?monkey=banana&tokenizer=abc", "?monkey=banana&tokenizer=abc"],
    ]);
  });

  test("matches reference on mixed-case Bearer variants and gate edge cases", () => {
    expectScrubParity([
      ["Bearer abcdefghijklmnop", "Bearer [REDACTED]"],
      ["bEaReR abcdef", "Bearer [REDACTED]"],
      ["BEARER\tabc==", "Bearer [REDACTED]"],
      ["prefix BeArEr\nabc.def-g_hi~j/k+l== suffix", "prefix Bearer [REDACTED] suffix"],
      ["Bearer  token", "Bearer [REDACTED]"],
      ["Bearer one and BeArEr two", "Bearer [REDACTED] and Bearer [REDACTED]"],
      ["foo-Bearer token", "foo-Bearer [REDACTED]"],
      ["Bearer", "Bearer"],
      ["Bearer ", "Bearer "],
      ["Bearerabc token", "Bearerabc token"],
      ["XBearer token", "XBearer token"],
      ["bearer\t===", "bearer\t==="],
    ]);
  });
});

  test("requestPinnedTarget supports HEAD while keeping Host authoritative", async () => {
    const seen: Array<{ readonly method?: string; readonly host?: string; readonly marker?: string }> = [];
    await withLoopbackServer((req, res) => {
      seen.push({ method: req.method, host: req.headers.host, marker: typeof req.headers["x-marker"] === "string" ? req.headers["x-marker"] : undefined });
      res.writeHead(200, { "Content-Type": "text/plain", "X-Reply": "ok" });
      if (req.method === "HEAD") res.end(); else res.end("hello");
    }, async (port) => {
      const expectedHost = "127.0.0.1:" + port;
      const target = { url: new URL("http://127.0.0.1:" + port + "/path?x=1"), hostname: "127.0.0.1", address: "127.0.0.1", family: 4 as const };
      const headRes = await requestPinnedTarget(target, { Host: "evil.example", "X-Marker": "head" }, undefined, "HEAD");
      expect(headRes.statusCode).toBe(200);
      expect(headRes.headers["x-reply"]).toBe("ok");
      headRes.resume();
      expect(seen).toEqual([{ method: "HEAD", host: expectedHost, marker: "head" }]);
    });
  });

describe("scoped permission save patterns", () => {
  const cwd = process.cwd();
  test("deriveSafeShellSavePattern scopes clean single commands and fails closed on unsafe, compound, or sensitive commands", () => {
    const insideFile = path.join(cwd, "test", "guardrails.test.ts");

    // Clean guardrails-specific commands not covered by the security property cases
    expect(deriveSafeShellSavePattern('git commit -m "fix: handle scoped save"', cwd)).toBe("git commit *");
    expect(deriveSafeShellSavePattern('git log --format="%H%n%s" -n 5', cwd)).toBe("git log *");
    expect(deriveSafeShellSavePattern("npm test", cwd)).toBe("npm test *");
    expect(deriveSafeShellSavePattern("npm run build -- --watch", cwd)).toBe("npm run build *");
    expect(deriveSafeShellSavePattern("bun test test/guardrails.test.ts", cwd)).toBe("bun test *");
    expect(deriveSafeShellSavePattern(`bun test "${insideFile}"`, cwd)).toBe("bun test *");
    expect(deriveSafeShellSavePattern("bun run typecheck", cwd)).toBe("bun run typecheck *");
    expect(deriveSafeShellSavePattern("pnpm run lint", cwd)).toBe("pnpm run lint *");
    expect(deriveSafeShellSavePattern("docker compose ps", cwd)).toBe("docker compose ps *");
    expect(deriveSafeShellSavePattern("cargo nextest run", cwd)).toBe("cargo nextest run *");
    expect(deriveSafeShellSavePattern("go test ./...", cwd)).toBe("go test *");
    expect(deriveSafeShellSavePattern("tsc --noEmit", cwd)).toBe("tsc *");
    expect(deriveSafeShellSavePattern('rg "handlePermissionRequest" src', cwd)).toBe("rg *");
    expect(deriveSafeShellSavePattern('rg "foo$" src', cwd)).toBe("rg *");
    expect(deriveSafeShellSavePattern('rg "foo\\$bar" src', cwd)).toBe("rg *");
    expect(deriveSafeShellSavePattern("Get-ChildItem src", cwd)).toBe("Get-ChildItem *");

    // Guardrails-specific compound, sensitive, and unsafe forms not covered by the security property cases
    for (const blocked of [
      'Get-Content "$env:APPDATA/file"',
      "echo %APPDATA%",
      "(git status)",
      "git status # trailing comment",
      'git commit -m "unclosed',
      "",
      "   ",
      "bun test --config=/etc/hosts",
      "git log --author=sk-ant-api03-1234567890abcdef1234",
      "rm -rf tmp",
      "Remove-Item -Recurse tmp",
      'bash -c "git status"',
      'sh -c "ls"',
      'pwsh -Command "git status"',
      "powershell -EncodedCommand AAA",
      "cmd /c dir",
      "sudo git status",
      "env FOO=1 git status",
      "FOO=1 git status",
      'node -e "process.exit(0)"',
      'python -c "print(1)"',
      "curl https://example.com",
      "npx some-tool",
      "agy usage",
      "./scripts/run.sh",
      "git push origin main",
      "git reset --hard HEAD",
      "git clean -fd",
      "git config user.name test",
      "git worktree remove wt-1",
      "git -C sub status",
      "git --no-pager status",
      "git",
      "npm run",
      "npm exec foo",
      'bun -e "1+1"',
      'bun eval "1+1"',
      "bun x cowsay hi",
      "docker exec -it app sh",
      "rg --pre evil foo",
    ]) {
      expect(deriveSafeShellSavePattern(blocked, cwd)).toBeUndefined();
    }
  });

  test("deriveSafeShellSavePattern exempts search pattern tokens while still blocking unsafe targets and flags", () => {
    for (const [command, expected] of [
      ['rg "process\\.env" src/', "rg *"],
      ['rg "process\\.env\\.[A-Z_]+" src', "rg *"],
      ['rg "credentials" src/', "rg *"],
      ['rg "foo/../bar" src/', "rg *"],
      ['rg -- "/api/v1" src/', "rg *"],
      ['grep -e "process\\.env" src/index.ts', "grep *"],
      ['grep --regexp="process\\.env" src/index.ts', "grep *"],
      ['git grep "process\\.env" src/', "git grep *"],
      ['rg "process\\.env" .env', undefined],
      ['rg "process\\.env" ../outside', undefined],
      ["grep -f .env foo", undefined],
      ["grep --file=.env foo", undefined],
      ["rg -g .env foo", undefined],
      ['git grep "process\\.env" .env', undefined],
      ["rg --pre evil foo", undefined],
      ['cat "process\\.env"', undefined],
    ] as const) expect(deriveSafeShellSavePattern(command, cwd)).toBe(expected);
  });

  test("deriveSafeShellSavePattern handles attached search options, rejects unsafe interpreters and globs, and allows safe workspace globs", () => {
    for (const [command, expected] of [
      ["grep -efoo src/index.ts", "grep *"],
      ["grep -e=foo src/index.ts", "grep *"],
      ["grep -fpatterns.txt src/index.ts", "grep *"],
      ["grep -f=patterns.txt src/index.ts", "grep *"],
      ["rg -g*.ts foo src/index.ts", "rg *"],
      ["rg -tjs foo src/index.ts", "rg *"],
      ["grep -efoo .env", undefined],
      ["grep -e=foo .env", undefined],
      ["grep -fpatterns.txt .env", undefined],
      ["grep -f.env foo", undefined],
      ["grep -f=.env foo", undefined],
      ["grep -f../outside foo", undefined],
      ["rg -g*.ts foo .env", undefined],
      ["rg -tjs foo .env", undefined],
      ["pythonw script.py", undefined],
      ["nodejs script.js", undefined],
      ["cscript script.vbs", undefined],
      ["wscript script.vbs", undefined],
      ["mshta https://example.com", undefined],
      ["git status ^../outside", undefined],
      ["cat ^.env", undefined],
      ["cat .e*", undefined],
      ["cat .g*", undefined],
      ["cat *env*", undefined],
      ["cat ?env", undefined],
      ["cat [.]env", undefined],
      ["cat .*", undefined],
      ["cat *credentials*", undefined],
      ["cat *.pem", undefined],
      ["cat src/*", undefined],
      ['rg "foo" src/*.ts', "rg *"],
      ["git log -- *.ts", "git log *"],
      ["cat src/*.ts", "cat *"],
      ["cat *.md", "cat *"],
    ] as const) {
      expect(deriveSafeShellSavePattern(command, cwd)).toBe(expected);
    }
  });
});

describe("security.mjs shared helpers and scrubSecrets fast-path parity", () => {
  test("shared path, error, and suggestion helpers match expected contracts", () => {
    expect(toPosixPath("D:\\a\\b\\c.ts")).toBe("D:/a/b/c.ts");
    expect(hasNonDriveColon("C:\\Users\\demo\\file.txt")).toBe(false);
    expect(hasNonDriveColon("C:\\Users\\demo\\file.txt:stream")).toBe(true);
    expect(hasNonDriveColon("relative:ads")).toBe(true);
    expect(isSensitiveExternalPath("C:\\Users\\demo\\.env")).toBe(true);
    expect(isSensitiveExternalPath("C:\\Users\\demo\\.git\\config")).toBe(true);
    expect(isSensitiveExternalPath("https://example.com/?token=abc")).toBe(true);
    expect(isSensitiveExternalPath("C:\\Users\\demo\\notes.md")).toBe(false);
    expect(formatError(new Error("leak " + "sk-" + "1234567890abcdef"))).toBe("leak [REDACTED]");
    expect(formatError("x".repeat(5_000)).length).toBe(4_000);
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("same", "same")).toBe(0);
    expect(suggestNames("rea", ["grep", "glob", "read", "stream"], 2)).toEqual(["read", "stream"]);
  });

  test("scrubSecrets fast-path leaves clean and punctuation-only text intact while redacting every secret class", () => {
    const clean = ["", "plain ascii summary", "no markers here 12345", "a + b - c * d / e"];
    for (const s of clean) expect(scrubSecrets(s)).toBe(s);
    expect(scrubSecrets("no markers with custom-env-secret", ["custom-env-secret"])).toBe("no markers with [REDACTED]");
    expect(scrubSecrets("a=1 b:2 c?d=3&e=4")).toBe("a=1 b:2 c?d=3&e=4");
    const samples: Array<[string, string]> = [
      ["-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----", "abc"],
      ["https://alice:hunter2@example.com/path", "hunter2"],
      ["https://example.com/?api_key=mykey123&ok=1", "mykey123"],
      ["Bearer abcdefghijklmnop", "abcdefghijklmnop"],
      ["Authorization: SecretHeaderVal", "SecretHeaderVal"],
      ["tok " + ["sk", "-", "1234567890abcdef"].join(""), "1234567890abcdef"],
      ["gh " + ["gh", "p_", "1234567890abcdef"].join(""), "1234567890abcdef"],
      ["aws " + ["AK", "IA", "IOSFODNN7EXAMPLE"].join(""), "IOSFODNN7EXAMPLE"],
      ["slack " + ["xox", "b-", "123456-abcdef"].join(""), "123456-abcdef"],
      ["password=supersecretvalue", "supersecretvalue"],
    ];
    for (const [input, needle] of samples) {
      const out = scrubSecrets(input);
      expect(out).not.toContain(needle);
      expect(out).toContain("[REDACTED]");
    }
  });
});

test("scrubDeepValue handles cycles, depth caps, Date, and typed arrays safely", () => {
  const secret = "cyc_secret_123456";
  const date = new Date("2026-01-02T03:04:05.000Z");
  const buf = Buffer.from("password=keepbinary");
  const u8 = new Uint8Array([1, 2, 3]);
  const input: Record<string, any> = { token: `tok ${secret}`, date, buf, u8, list: [`${secret}`] };
  input.self = input;
  input.list.push(input);
  const shared = { v: secret };
  input.a = shared;
  input.b = shared;

  const out = scrubDeepValue(input, [secret]) as Record<string, any>;
  expect(out.token).toBe("tok [REDACTED]");
  expect(out.self).toBe("[Circular]");
  expect(out.list).toEqual(["[REDACTED]", "[Circular]"]);
  expect(out.date).toBe(date);
  expect(out.buf).toBe(buf);
  expect(out.u8).toBe(u8);
  expect(out.a).toEqual({ v: "[REDACTED]" });
  expect(out.b).toEqual({ v: "[REDACTED]" });

  let deep: Record<string, any> = { s: secret };
  for (let i = 0; i < 80; i += 1) deep = { child: deep };
  const serialized = JSON.stringify(scrubDeepValue(deep, [secret]));
  expect(serialized).not.toContain(secret);
  expect(serialized).toContain("[MaxDepth]");
});

test("isSensitiveExternalPath matches combined relative and resource verdicts", () => {
  const candidates = [
    "C:\\Users\\demo\\notes.txt",
    "C:\\Users\\demo\\.ssh\\config",
    "D:\\work\\src\\index.ts",
    "/etc/hostname",
    "/tmp/notes.md",
    "https://example.com/docs/page",
    "https://example.com/?page=1&token=abc",
    "https://user:pass@example.com/",
    "file:///tmp/notes.txt",
    "https://example.com/docs/key.pem",
    "folder/colon:name.txt",
    "folder/.env.example",
    "folder/.env.local",
    "C:/work/.git/config",
  ];
  for (const value of candidates) {
    const legacy = isSensitiveRelativePath(value, { allowDrivePrefix: true, blockGitDir: true, blockColonSegments: true }) || isSensitiveResource(value);
    expect(isSensitiveExternalPath(value)).toBe(legacy);
  }
  expect(isSensitiveExternalPath("C:\\Users\\demo\\notes.txt")).toBe(false);
  expect(isSensitiveExternalPath("folder/.env.local")).toBe(true);
  expect(isSensitiveExternalPath("folder/colon:name.txt")).toBe(true);
});

test("UTF-8 truncation helpers preserve code point boundaries and marker budgets", () => {
  const emoji = "\u{1F600}";
  expect(trimUtf8(`ab${emoji}cd`, 5)).toBe("ab");
  expect(trimUtf8(`ab${emoji}cd`, 6)).toBe(`ab${emoji}`);
  expect(trimUtf8Tail(`ab${emoji}cd`, 5)).toBe("cd");
  expect(trimUtf8Tail(`ab${emoji}cd`, 6)).toBe(`${emoji}cd`);
  expect(truncateMiddleUtf8("abcdef", 4, "...[x]...")).toBe("...[");
  expect(truncateMiddleUtf8("abcdefghij", 9, "...")).toBe("abc...hij");
  expect(truncateUtf8("hello", 10, "...")).toBe("hello");
  expect(truncateUtf8("abcdefghij", 9, "...")).toBe("abc...hij");
  expect(truncateUtf8("abcdefghij", 3, "....")).toBe("abc");
  expect(truncateUtf8("abcdefgh", 7, "...")).toBe("ab...gh");
});

describe("security regression fixes", () => {
  const globOptions = { targets: [".env", "secret", "token"], skipDoubleStar: true, checkRelativePath: true };
  const globCases: Array<[string, boolean]> = [
    ["[z-a]", false],
    ["[z-a]*", false],
    ["foo*/secret/config.json", true],
    ["token/*.txt", true],
    ["[.]env", true],
    ["src/*.ts", false],
    ["foo/*.ts", false],
  ];
  test.each(globCases)("matchesSensitiveGlobToken handles %s", (raw, expected) => {
    expect(() => matchesSensitiveGlobToken(raw, globOptions)).not.toThrow();
    expect(matchesSensitiveGlobToken(raw, globOptions)).toBe(expected);
  });

  const resourceUrlCases: Array<[string, boolean]> = [
    ["file:/etc/shadow", true],
    ["file:\\etc\\passwd", true],
    ["https:/example.com/?token=abc", true],
    ["https:/user:pass@host", true],
    ["http:\\example.com\\?api_key=abc", true],
    ["file:///tmp/notes.txt?secret=abc", true],
    ["file:/tmp/notes.txt", false],
    ["https:/example.com/docs/guide.md", false],
    ["https:/example.com/?page=1", false],
  ];
  test.each(resourceUrlCases)("isSensitiveResource handles %s", (resource, expected) => {
    expect(isSensitiveResource(resource)).toBe(expected);
  });

  const shellSaveCases: Array<[string, string | undefined, boolean]> = [
    ["cat [z-a]", "cat *", true],
    ["cat foo*/secrets/config.json", undefined, true],
    ["cat src/*.ts", "cat *", true],
    ["cat foo/*.ts", "cat *", true],
    ["Select-String -Path .env foo", undefined, false],
    ["Select-String -LiteralPath .env foo", undefined, false],
    ["Select-String -Pattern:secret .env", undefined, false],
    ["Select-String -Path:.env foo", undefined, false],
    ["Select-String -Path src/a.ts secret", "Select-String *", false],
    ["grep -if .env", undefined, false],
    ["rg -if.env foo", undefined, false],
    ["rg -g*.env foo src", undefined, false],
    ["rg -ig*.env foo src", undefined, false],
    ["grep -iefoo .env", undefined, false],
    ["grep -if patterns.txt src/a.ts", "grep *", false],
    ["rg -g*.ts foo src", "rg *", false],
    ["rg -ig*.ts foo src", "rg *", false],
    ["grep -iefoo src/a.ts", "grep *", false],
    ["cat C:..\\secret.txt", undefined, false],
    ["cat C:secret.txt", undefined, false],
    ["cat \\secret.txt", undefined, false],
    ["cat \\Windows\\win.ini", undefined, false],
    ["cat src\\index.ts", "cat *", false],
  ];
  test.each(shellSaveCases)("deriveSafeShellSavePattern handles shell-save edge case %s", (command, expected, checkNoThrow) => {
    if (checkNoThrow) expect(() => deriveSafeShellSavePattern(command, process.cwd())).not.toThrow();
    expect(deriveSafeShellSavePattern(command, process.cwd())).toBe(expected);
  });

  const bracketedQueryCases: Array<[string, string, boolean]> = [
    ["https://api.example.com/?filter[token]=abc", "https://api.example.com/?filter[token]=[REDACTED]", true],
    ["https://api.example.com/?auth[api_key]=abc", "https://api.example.com/?auth[api_key]=[REDACTED]", true],
    ["https://api.example.com/?params[secret]=abc", "https://api.example.com/?params[secret]=[REDACTED]", true],
    ["https://api.example.com/?filter%5Btoken%5D=abc", "https://api.example.com/?filter%5Btoken%5D=[REDACTED]", true],
    ["https://api.example.com/?filter[user][apiKey]=abc", "https://api.example.com/?filter[user][apiKey]=[REDACTED]", true],
    ["https://api.example.com/?filter[name]=alice", "https://api.example.com/?filter[name]=alice", false],
    ["https://api.example.com/?filter%5Bname%5D=alice&page=2", "https://api.example.com/?filter%5Bname%5D=alice&page=2", false],
  ];
  test.each(bracketedQueryCases)("bracketed query parameters are detected and redacted selectively in %s", (input, expected, sensitive) => {
    expect(mightContainSecret(input)).toBe(true);
    expect(scrubSecrets(input)).toBe(expected);
    expect(isSensitiveResource(input)).toBe(sensitive);
  });

  const blockedStaticMcpNames = [
    "opencode.session",
    "builtin.foo",
    "opencode_worktree",
    "opencode_subagent",
    "opencode-worktree",
    "opencode-subagent",
    "opencode-skill",
    "code",
    "code.internal",
    "opencode_delegate",
    "opencode_plugin_tools",
    "opencode_worktree.action",
    "OpenCode.Session",
  ];
  test.each(blockedStaticMcpNames)("resolveCodeModeMcpTargets rejects blocked static MCP entry %s", (name) => {
    const entries: Array<readonly [string, any]> = [[name, { type: "local", command: ["node", "server.js"] }]];
    expect(resolveCodeModeMcpTargets(entries, { enabled: true })).toEqual([]);
    expect(resolveCodeModeMcpTargets(entries, { enabled: true, mcpAllow: [name] })).toEqual([]);
  });

  const allowedStaticMcpEntries: Array<[string, any, string]> = [
    ["legit-mcp", { type: "local", command: ["node", "server.js"] }, "legit-mcp"],
    ["opencode-memory", { type: "local", command: ["node", "memory.js"] }, "opencode-memory"],
    ["browser.tabs", { type: "remote", url: "https://mcp.example.com/mcp" }, "browser.tabs"],
  ];
  test.each(allowedStaticMcpEntries)("resolveCodeModeMcpTargets keeps valid static MCP entry %s", (name, config, expected) => {
    const targets = resolveCodeModeMcpTargets([[name, config]], { enabled: true, mcpAllow: [name] });
    expect(targets.map((target) => target.name)).toEqual([expected]);
  });

});

describe("B24 and B25 security regression fixes", () => {
  const camelCaseSecretKeyCases: Array<[string]> = [
    ["accessToken"],
    ["clientSecret"],
    ["privateKey"],
    ["refreshToken"],
    ["authToken"],
    ["secretKey"],
    ["accessKey"],
  ];
  test.each(camelCaseSecretKeyCases)("B24: redacts camelCase secret key %s on short and long text", (name) => {
    const payload = "camelSecretPayload123";
    for (const text of [`${name}="${payload}" end`, `${LONG_PAD} ${name}: ${payload} tail`]) {
      expect(mightContainSecret(text)).toBe(true);
      const out = scrubSecrets(text);
      expect(out).not.toContain(payload);
      expect(out).toContain(`${name}=[REDACTED]`);
      expect(out).toBe(referenceScrubSecrets(text));
    }
  });

  const nonCamelKeyCases: Array<[string]> = [
    ["accessTokens=abc123"],
    ["privateKeys=abc123"],
    ["accessKeyId=abc123"],
    ["monkey=banana"],
    ["tokenizer=abc123"],
  ];
  test.each(nonCamelKeyCases)("B24: leaves non-matching key-value %s unchanged", (text) => {
    expect(mightContainSecret(text)).toBe(false);
    expect(scrubSecrets(text)).toBe(text);
    expect(referenceScrubSecrets(text)).toBe(text);
  });

  const escapedQueryCases: Array<[string, string]> = [
    [String.raw`https://api.example.com/?token=\"SECRET\"`, "https://api.example.com/?token=[REDACTED]"],
    [String.raw`?secret=\'shh\'&page=2`, "?secret=[REDACTED]&page=2"],
    [String.raw`{"url":"https://api.example.com/?token=\"SECRET\""}`, String.raw`{"url":"https://api.example.com/?token=[REDACTED]"}`],
    [String.raw`?foo+auth=\"SECRET\"&page=2`, "?foo+auth=[REDACTED]&page=2"],
  ];
  test.each(escapedQueryCases)("B25: redacts JSON-escaped query quotes in %s", (input, expected) => {
    expect(mightContainSecret(input)).toBe(true);
    expect(scrubSecrets(input)).toBe(expected);
    expect(scrubSecrets(input)).toBe(referenceScrubSecrets(input));
  });

  const extendedQueryNameCases: Array<[string, string, boolean]> = [
    ["https://api.example.com/?foo+sig=abc123", "https://api.example.com/?foo+sig=[REDACTED]", true],
    ["https://api.example.com/?foo~auth=abc123", "https://api.example.com/?foo~auth=[REDACTED]", true],
    ["https://api.example.com/?foo~sig=abc123&page=2", "https://api.example.com/?foo~sig=[REDACTED]&page=2", true],
    ["https://api.example.com/?foo+credential=abc123&page=2", "https://api.example.com/?foo+credential=[REDACTED]&page=2", true],
    ["https://api.example.com/?foo+bar=abc123&foo~baz=2", "https://api.example.com/?foo+bar=abc123&foo~baz=2", false],
  ];
  test.each(extendedQueryNameCases)("B25: handles + and ~ in query parameter names for %s", (input, expected, sensitive) => {
    expect(mightContainSecret(input)).toBe(true);
    expect(scrubSecrets(input)).toBe(expected);
    expect(scrubSecrets(input)).toBe(referenceScrubSecrets(input));
    expect(isSensitiveResource(input)).toBe(sensitive);
  });

  const userinfoCases: Array<[string, string]> = [
    ["redis://:secret@host", "redis://[REDACTED]:[REDACTED]@host"],
    ["redis://:s3cr3t@127.0.0.1:6379/0", "redis://[REDACTED]:[REDACTED]@127.0.0.1:6379/0"],
    ["https://user:@host/path", "https://[REDACTED]:[REDACTED]@host/path"],
    ["https://user:p@ss@host/path", "https://[REDACTED]:[REDACTED]@host/path"],
    ["https://u@ser:pass@host/path", "https://[REDACTED]:[REDACTED]@host/path"],
  ];
  test.each(userinfoCases)("B25: redacts URL userinfo edge case %s", (input, expected) => {
    expect(mightContainSecret(input)).toBe(true);
    expect(scrubSecrets(input)).toBe(expected);
    expect(scrubSecrets(input)).toBe(referenceScrubSecrets(input));
  });

  const nonUserinfoUrls: Array<[string]> = [
    ["https://example.com/path@segment"],
    ["https://example.com/?next=user@example.com"],
    ["https://example.com?next=user@example.com"],
    ["mailto:user@example.com"],
    ["redis://@host"],
    ["https://:@host"],
  ];
  test.each(nonUserinfoUrls)("B25: leaves non-userinfo URL %s unchanged", (text) => {
    expect(scrubSecrets(text)).toBe(text);
    expect(scrubSecrets(text)).toBe(referenceScrubSecrets(text));
  });
});

describe("B27, B28, and B29 shell save pattern regression fixes", () => {
  const cwd = process.cwd();

  const b27Cases: Array<[string, string | undefined]> = [
    ["rg --files .env", undefined],
    ["rg --files /secret.txt", undefined],
    ["rg --files ../outside", undefined],
    ["rg --type-list .env", undefined],
    ["rg --files src", "rg *"],
    ["rg --type-list", "rg *"],
    ["rg --files-with-matches pattern src", "rg *"],
    ["findstr /f:.env foo", undefined],
    ["findstr /F:patterns.txt foo src", undefined],
    ["findstr needle src", "findstr *"],
  ];
  test.each(b27Cases)("B27: deriveSafeShellSavePattern handles %s", (command, expected) => {
    expect(deriveSafeShellSavePattern(command, cwd)).toBe(expected);
  });

  const b28Cases: Array<[string, string | undefined]> = [
    ["echo %PATH:..=..%", undefined],
    ["echo %CD:~0,2%", undefined],
    ['cat ".. \\secret.txt"', undefined],
    ['cat ".. .\\secret.txt"', undefined],
    ['cat ".. /secret.txt"', undefined],
    ["cat /secret.txt", undefined],
    ["cat ~root/notes.txt", undefined],
    ["cat ~-/notes.txt", undefined],
    ["cat ~+/notes.txt", undefined],
    ["cat ~root", undefined],
    ["cat .\\env", undefined],
    ["cat .\\./outside", undefined],
    ['git log --format="%H:%s"', "git log *"],
    ['cat "..notes.txt"', "cat *"],
    ["cat ./~notes.txt", "cat *"],
    ["cat .\\notes.txt", "cat *"],
    ["cat ./src/index.ts", "cat *"],
  ];
  test.each(b28Cases)("B28: deriveSafeShellSavePattern handles %s", (command, expected) => {
    expect(deriveSafeShellSavePattern(command, cwd)).toBe(expected);
  });

  const b29Cases: Array<[string, string | undefined]> = [
    ["command ls", undefined],
    ["call build.cmd", undefined],
    ["if exist src", undefined],
    ["busybox echo hi", undefined],
    ["mawk file.txt", undefined],
    ["nawk file.txt", undefined],
    ["docker compose run app", undefined],
    ["docker build .", undefined],
    ["kubectl run nginx --image=nginx", undefined],
    ["git grep -O foo src", undefined],
    ["git grep -Oless foo src", undefined],
    ["git grep --open-files-in-pager foo src", undefined],
    ["git grep --open-files-in-pager=vim foo src", undefined],
    ["echo ok", "echo *"],
    ["docker compose ps", "docker compose ps *"],
    ["kubectl get pods", "kubectl get *"],
    ["git grep -o pattern src", "git grep *"],
    ["git grep -n pattern src", "git grep *"],
  ];
  test.each(b29Cases)("B29: deriveSafeShellSavePattern handles %s", (command, expected) => {
    expect(deriveSafeShellSavePattern(command, cwd)).toBe(expected);
  });
});
