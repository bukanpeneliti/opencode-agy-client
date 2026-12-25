import { describe, expect, test } from "bun:test";
import http from "node:http";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { isPathInsideRoot, isSensitiveRelativePath, isSensitiveResource, mightContainSecret, scrubDeepValue, scrubSecrets, utf8SafePrefixEnd, utf8SafeSuffixStart } from "../src/security.mjs";
import { deriveSafeShellSavePattern, isUnsafeWorkspacePath } from "../src/session-permissions.js";
import { requestPinnedTarget } from "../src/code-mode-mcp.mjs";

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

const sensitiveQueryUrl = gen
  .tuple(sensitiveQueryName, queryPosition, gen.bool())
  .map(([name, position, secure]) => {
    const query = position === "first" ? `${name}=abc123&page=2` : `page=2&${name}=abc123`;
    return `${secure ? "https" : "http"}://api.example.com/v1/items?${query}`;
  });

const benignQueryUrl = gen
  .tuple(benignQueryName, queryPosition)
  .map(([name, position]) => {
    const query = position === "first" ? `${name}=abc123&page=2` : `page=2&${name}=abc123`;
    return `https://api.example.com/v1/items?${query}`;
  });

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
    const server = http.createServer((req, res) => {
      seen.push({ host: req.headers.host, url: req.url });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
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
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
});

describe("scrubSecrets guarded stages match the unguarded regex chain", () => {
  const REF_SENSITIVE_QUERY_WORDS = new Set(["token", "secret", "password", "passwd", "pwd", "key", "signature", "sig", "credential", "credentials", "auth", "authorization", "apikey", "jwt", "bearer"]);
  const refIsSensitiveQueryName = (name: string) =>
    name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some((w) => REF_SENSITIVE_QUERY_WORDS.has(w));

  function unguardedScrubSecrets(text: string, secrets?: readonly string[]): string {
    if (!text) return text;
    let scrubbed: string = text;
    if (secrets) {
      const sorted = [...secrets].filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length);
      for (const v of sorted) scrubbed = scrubbed.split(v).join("[REDACTED]");
    }
    return scrubbed
      .replace(/(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]{0,16384}?-----END [A-Z ]+-----["']?/gi, "[REDACTED]")
      .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@]+)(?::([^/\s@]+))?@/gi, (_m: string, scheme: string, _user: string, password?: string) =>
        password === undefined ? `${scheme}[REDACTED]@` : `${scheme}[REDACTED]:[REDACTED]@`,
      )
      .replace(/([?&])([A-Za-z0-9_.-]+)=([^&#\s"']+)/g, (match: string, sep: string, name: string) =>
        refIsSensitiveQueryName(name) ? `${sep}${name}=[REDACTED]` : match,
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
        /\b(password|passwd|pwd|token|secret|api_key|apikey|access_key|private_key|client_secret|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|`(?:[^`\\\r\n]|\\.)*`|["'`][^\s]*|[^\s"'`{}()[\],;][^\s"'`]*)/gi,
        (_m: string, name: string) => `${name}=[REDACTED]`,
      );
  }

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
    { text: "jwt " + ["eyJ", "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", ".", "eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0", ".", "sig", "naturepart123"].join("") + " end" },
    { text: "oauth " + ["ya2", "9.AbC", "dEfGhij123456"].join("") + " end" },
    { text: "refresh " + ["1//", "0gAbC", "dEfGhij123456"].join("") + " end" },
    { text: "key " + ["sk", "-", "123456", "7890abcdef"].join("") + " end" },
    { text: "google " + ["AI", "za", "SyD123", "4567890abcd"].join("") + " end" },
    { text: "gh " + ["gh", "p_", "123456", "7890abcdefghij"].join("") + " end" },
    { text: "gh " + ["gh", "o_", "123456", "7890abcdefghij"].join("") + " end" },
    { text: "gh " + ["gh", "u_", "123456", "7890abcdefghij"].join("") + " end" },
    { text: "gh " + ["gh", "s_", "123456", "7890abcdefghij"].join("") + " end" },
    { text: "gh " + ["gh", "r_", "123456", "7890abcdefghij"].join("") + " end" },
    { text: "pat " + ["github", "_pat_", "123456", "7890abcdefghijklmnop"].join("") + " end" },
    { text: "stripe " + ["sk_l", "ive_", "123456", "7890abcd"].join("") + " end" },
    { text: "stripe " + ["sk_t", "est_", "123456", "7890abcd"].join("") + " end" },
    { text: "npm " + ["np", "m_", "123456", "7890abcdef"].join("") + " end" },
    { text: "hf " + ["hf", "_", "123456", "7890abcdef"].join("") + " end" },
    { text: "gl " + ["glp", "at-", "123456", "7890abcdef"].join("") + " end" },
    { text: "aws " + ["AK", "IA", "IOSFOD", "NN7EXAMPLE"].join("") + " end" },
    { text: "aws " + ["AS", "IA", "IOSFOD", "NN7EXAMPLE"].join("") + " end" },
    { text: "slack " + ["xox", "a-", "123456", "7890-abcdef"].join("") + " end" },
    { text: "slack " + ["xox", "b-", "123456", "7890-abcdef"].join("") + " end" },
    { text: "slack " + ["xox", "p-", "123456", "7890-abcdef"].join("") + " end" },
    { text: "slack " + ["xox", "r-", "123456", "7890-abcdef"].join("") + " end" },
    { text: "slack " + ["xox", "s-", "123456", "7890-abcdef"].join("") + " end" },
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
    { text: "MY_KEY=topsecretvalue end" },
    { text: "MY_TOKEN=topsecretvalue end" },
    { text: "MY_SECRET=topsecretvalue end" },
    { text: "MY_PASSWORD=topsecretvalue end" },
    { text: "BEARER abcdefghijklmnop" },
    { text: "BeArEr abcdefghijklmnop" },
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
      expect(scrubSecrets(text, secrets)).toBe(unguardedScrubSecrets(text, secrets));
    }
  });

  test("guarded scrubSecrets equals the unguarded chain on chained replacements", () => {
    const chained: Array<{ text: string; secrets?: string[] }> = [
      { text: "https://user:pass@example.com/ Bearer abcdefghijklmnop", secrets: ["://user:pass@"] },
      { text: "-----BEGIN PRIVATE KEY-----\nbodysecret123456\n-----END PRIVATE KEY-----", secrets: ["-----BEGIN PRIVATE KEY-----"] },
      { text: "-----BEGIN PRIVATE KEY-----\nbodysecret123456\n-----END PRIVATE KEY-----", secrets: ["-----"] },
      { text: "Bearer abcdefghijklmnop Authorization: abcdefghijklmnop", secrets: ["Bearer abcdefghijklmnop"] },
      { text: "jwt " + ["eyJ", "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", ".", "eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0", ".", "sig", "naturepart123"].join("") + "", secrets: ["eyJ"] },
      { text: "password=hunter2secret token=abc123secret", secrets: ["password="] },
      { text: "https://e.com/?token=abc123456&page=2", secrets: ["?"] },
      { text: "https://e.com/?page=2&token=abc123456", secrets: ["&"] },
      { text: "Authorization: Bearer abcdefghijklmnop" },
      { text: "Bearer token=abc123456789 password=hunter2secret" },
      { text: "https://user:pass@example.com/?token=abc123456 Bearer abcdefghijklmnop" },
      { text: ["sk", "-", "123456", "7890abcdef"].join("") + " and literal123456", secrets: ["literal123456"] },
    ];
    for (const { text, secrets } of chained) {
      expect(scrubSecrets(text, secrets)).toBe(unguardedScrubSecrets(text, secrets));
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
      expect(scrubSecrets(text)).toBe(unguardedScrubSecrets(text));
    }
    const nearMiss = ["Bearer appears as a word", "-----".repeat(100), "https://" + "a".repeat(5_000)];
    for (const text of nearMiss) {
      expect(scrubSecrets(text)).toBe(unguardedScrubSecrets(text));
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
      expect(scrubSecrets(text)).toBe(unguardedScrubSecrets(text));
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
      expect(scrubSecrets(text)).toBe(unguardedScrubSecrets(text));
    }),
  );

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

  const parityCases: Array<[unknown, Record<string, any>, boolean]> = [
    ["C:\\repo\\src\\index.ts", { allowDrivePrefix: true }, false],
    ["C:\\repo\\src\\index.ts", { allowDrivePrefix: true, blockColonSegments: true }, false],
    ["C:\\repo\\src\\index.ts", { blockColonSegments: true }, true],
    ["/C:/repo/src/index.ts", { allowDrivePrefix: true }, false],
    ["\\D:\\work\\.env", { allowDrivePrefix: true }, true],
    ["C:\\repo\\.ssh\\id_rsa", { allowDrivePrefix: true }, true],
    ["C:relative\\.env", { allowDrivePrefix: true }, true],
    ["//C:/repo/src/index.ts", { allowDrivePrefix: true, blockColonSegments: true }, true],
    ["1:/repo/src/index.ts", { allowDrivePrefix: true }, false],
    ["SRC\\Nested\\ID_RSA", {}, true],
    ["Repo\\.GEMINI\\CONFIG\\SKILLS\\MySkill\\SKILL.md", {}, false],
    ["REPO\\SECRETS\\file.txt", {}, true],
    [".env", {}, true],
    ["config/.env.local", {}, true],
    ["config/.env.production", {}, true],
    ["config/.env.example", {}, false],
    ["config/.env.sample", {}, false],
    ["config/.env.template", {}, false],
    ["config/.ENV.EXAMPLE", {}, false],
    ["config/.env.example.bak", {}, true],
    ["config/.envrc", {}, true],
    [".env.", {}, true],
    [".env . ", {}, true],
    [".env\t", {}, false],
    [".env.example.", {}, false],
    [".ssh. /config", {}, true],
    [".gemini. /config/skills/a/SKILL.md", {}, false],
    ["certs/key.pem. ", {}, true],
    ["notes.txt:Zone.Identifier", {}, false],
    ["notes.txt:Zone.Identifier", { blockColonSegments: true }, true],
    ["src/file.txt::$DATA", {}, false],
    ["src/file.txt::$DATA", { blockColonSegments: true }, true],
    ["HEAD:.env", {}, true],
    ["HEAD:.env", { blockColonSegments: true }, true],
    [".env::$DATA", {}, true],
    [".gemini:foo/config/skills/x", {}, false],
    [".gemini:foo/config/skills/x", { blockColonSegments: true }, true],
    ["foo:.gemini/config/skills/x", {}, false],
    ["foo:.gemini/config/skills/x", { blockColonSegments: true }, true],
    ["foo:bar:baz.txt", {}, false],
    ["foo:token.json", {}, true],
    ["foo:key.pem", {}, true],
    ["foo:bar:key.pem", {}, true],
    [":::", {}, false],
    [":::", { blockColonSegments: true }, true],
    [".gemini/config/skills/my-skill/SKILL.md", {}, false],
    [".gemini/config/skills/../../settings.json", {}, true],
    ["../.gemini/config/skills/my-skill/SKILL.md", {}, true],
    [".gemini/../config/skills/x", {}, true],
    [".gemini/config/../skills/x", {}, true],
    [".gemini/config/skills/../x", {}, true],
    [".gemini/.. /config/skills/x", {}, true],
    ["foo/.gemini/config/skills/x", {}, false],
    [".gemini/config/skills", {}, false],
    [".gemini/config/skillsx/x", {}, true],
    [".gemini/config/x/skills", {}, true],
    [".gemini//config//skills//x", {}, false],
    [".gemini\\config\\skills\\x", {}, false],
    [".gemini/config/skills/.env", {}, true],
    [".gemini/config/skills/.git/config", { blockGitDir: true }, true],
    [".gemini/config/skills/.git/config", { blockGitDir: false }, false],
    ["config/serviceaccount.json", {}, false],
    ["config/serviceaccount-prod.json", {}, true],
    ["config/service-account.json", {}, true],
    ["config/service_account.json", {}, true],
    ["config/serviceaccount1.json", {}, true],
    ["config/token.json", {}, true],
    ["config/token.json.bak", {}, false],
    ["config/tokendata.json", {}, true],
    ["infra/terraform.tfstate", {}, true],
    ["infra/terraform.tfstate.backup", {}, true],
    ["infra/terraform.tfstatex", {}, false],
    ["infra/terraform.tfstate.", {}, true],
    ["keys/id_rsa", {}, true],
    ["keys/id_ed25519.pub", {}, true],
    ["keys/id_ecdsa.pub.old", {}, true],
    ["keys/id_dsa.txt", {}, true],
    ["keys/id_rsax", {}, false],
    ["keys/my_id_rsa", {}, false],
    ["keys/ID_RSA", {}, true],
    ["src/credentials/file.txt", {}, true],
    ["a/b/.aws/credentials", {}, true],
    ["a/b/secrets/c.txt", {}, true],
    ["a/b/gcloud/config", {}, true],
    ["a/b/.kube/config", {}, true],
    ["a/b/.git/config", { blockGitDir: true }, true],
    ["a/b/.git/config", { blockGitDir: false }, false],
    ["a/b/git/config", {}, false],
    ["", {}, false],
    ["///", {}, false],
    ["\\\\", {}, false],
    [null, {}, false],
    [undefined, {}, false],
    [null, { allowDrivePrefix: true }, false],
    [42, {}, false],
    [false, {}, false],
    [[], {}, false],
    [["a", ".env"], {}, false],
    [["a/.env"], {}, true],
    ["İ/.env", {}, true],
    ["ΟΣ/.ENV", {}, true],
    ["K/.env", {}, true],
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
      `${longPad} aUtHoRiZaTiOn: abcdefghijklmnop`,
      `${longPad} PrOxY-AuThOrIzAtIoN: abcdefghijklmnop`,
      `${longPad} X-ApI-KeY: abcdefghijklmnop`,
      `${longPad} CoOkIe: session=abcdefghijklmnop`,
      `${longPad} SeT-CoOkIe: sid=abcdefghijklmnop`,
      `${longPad} PaSsWoRd=hunter2secret`,
      `${longPad} ToKeN=abc123secret`,
      `${longPad} SeCrEt=abc123secret`,
      `${longPad} My_KeY=topsecretvalue`,
      `${longPad} My_ToKeN=topsecretvalue`,
      `${longPad} My_SeCrEt=topsecretvalue`,
      `${longPad} My_PaSsWoRd=topsecretvalue`,
      `${longPad} API_KEY=abc123secret`,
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
  expect(utf8SafePrefixEnd(Buffer.from("hello"), 0)).toBe(0);
  expect(utf8SafePrefixEnd(Buffer.from("hello"), -5)).toBe(0);
  expect(utf8SafePrefixEnd(Buffer.from("hello"), 10)).toBe(5);
  // "a" (1 byte) + "é" (2 bytes) + "中" (3 bytes) + "😀" (4 bytes) = 10 bytes
  const buf = Buffer.from("aé中😀", "utf8");
  expect(buf.byteLength).toBe(10);
  expect(utf8SafePrefixEnd(buf, 1)).toBe(1);
  expect(utf8SafePrefixEnd(buf, 2)).toBe(1);
  expect(utf8SafePrefixEnd(buf, 3)).toBe(3);
  expect(utf8SafePrefixEnd(buf, 4)).toBe(3);
  expect(utf8SafePrefixEnd(buf, 5)).toBe(3);
  expect(utf8SafePrefixEnd(buf, 6)).toBe(6);
  expect(utf8SafePrefixEnd(buf, 7)).toBe(6);
  expect(utf8SafePrefixEnd(buf, 8)).toBe(6);
  expect(utf8SafePrefixEnd(buf, 9)).toBe(6);
  expect(utf8SafePrefixEnd(buf, 10)).toBe(10);
});

test("utf8SafeSuffixStart never splits multi-byte UTF-8 sequences", () => {
  expect(utf8SafeSuffixStart(Buffer.from(""), 10)).toBe(0);
  expect(utf8SafeSuffixStart(Buffer.from("hello"), 0)).toBe(5);
  expect(utf8SafeSuffixStart(Buffer.from("hello"), -5)).toBe(5);
  expect(utf8SafeSuffixStart(Buffer.from("hello"), 10)).toBe(0);
  // "a" (1 byte) + "é" (2 bytes) + "中" (3 bytes) + "😀" (4 bytes) = 10 bytes
  const buf = Buffer.from("aé中😀", "utf8");
  expect(buf.byteLength).toBe(10);
  expect(utf8SafeSuffixStart(buf, 1)).toBe(10);
  expect(utf8SafeSuffixStart(buf, 2)).toBe(10);
  expect(utf8SafeSuffixStart(buf, 3)).toBe(10);
  expect(utf8SafeSuffixStart(buf, 4)).toBe(6);
  expect(utf8SafeSuffixStart(buf, 5)).toBe(6);
  expect(utf8SafeSuffixStart(buf, 6)).toBe(6);
  expect(utf8SafeSuffixStart(buf, 7)).toBe(3);
  expect(utf8SafeSuffixStart(buf, 8)).toBe(3);
  expect(utf8SafeSuffixStart(buf, 9)).toBe(1);
  expect(utf8SafeSuffixStart(buf, 10)).toBe(0);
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
    const short = scrubSecrets(`${header}: ${payload}`);
    expect(short).not.toContain(payload);
    expect(short).toContain("[REDACTED]");
    const longPad = "prose words with: colons = equals and commas, ".repeat(16);
    const longText = `${longPad} ${header}: ${payload} tail`;
    const long = scrubSecrets(longText);
    expect(long).not.toContain(payload);
    expect(long).toContain("[REDACTED]");
  }
});

test("scrubSecrets covers every KEY_VALUE_TRIGGER_RE branch on short and long strings", () => {
  const names = [
    "password", "passwd", "pwd", "token", "secret", "api_key", "apikey", "access_key", "private_key", "client_secret",
    "MY_KEY", "MY_TOKEN", "MY_SECRET", "MY_PASSWORD", "DATABASE_PASSWORD", "MY_CUSTOM_TOKEN",
  ];
  for (const name of names) {
    const payload = "keyvaluepayload987";
    const short = scrubSecrets(`${name}=${payload} end`);
    expect(short).not.toContain(payload);
    expect(short).toContain("[REDACTED]");
    const longPad = "prose words with: colons = equals and commas, ".repeat(16);
    const longText = `${longPad} ${name}=${payload} tail`;
    const long = scrubSecrets(longText);
    expect(long).not.toContain(payload);
    expect(long).toContain("[REDACTED]");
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
    const payloads = [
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
    for (const payload of payloads) {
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
  const REF_SENSITIVE_QUERY_WORDS = new Set(["token", "secret", "password", "passwd", "pwd", "key", "signature", "sig", "credential", "credentials", "auth", "authorization", "apikey", "jwt", "bearer"]);
  const refIsSensitiveQueryName = (name: string) =>
    name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some((w) => REF_SENSITIVE_QUERY_WORDS.has(w));

  function referenceScrubSecrets(text: string, secrets?: readonly string[]): string {
    if (!text) return text;
    let scrubbed: string = text;
    if (secrets) {
      const sorted = [...secrets].filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length);
      for (const v of sorted) scrubbed = scrubbed.split(v).join("[REDACTED]");
    }
    return scrubbed
      .replace(/(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]{0,16384}?-----END [A-Z ]+-----["']?/gi, "[REDACTED]")
      .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@]+)(?::([^/\s@]+))?@/gi, (_m: string, scheme: string, _user: string, password?: string) =>
        password === undefined ? `${scheme}[REDACTED]@` : `${scheme}[REDACTED]:[REDACTED]@`,
      )
      .replace(/([?&])([A-Za-z0-9_.-]+)=([^&#\s"']+)/g, (match: string, sep: string, name: string) =>
        refIsSensitiveQueryName(name) ? `${sep}${name}=[REDACTED]` : match,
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
        /\b(password|passwd|pwd|token|secret|api_key|apikey|access_key|private_key|client_secret|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|`(?:[^`\\\r\n]|\\.)*`|["'`][^\s]*|[^\s"'`{}()[\],;][^\s"'`]*)/gi,
        (_m: string, name: string) => `${name}=[REDACTED]`,
      );
  }

  test("redacts sensitive camelCase, dotted, hyphenated, and underscored query names", () => {
    const cases: Array<[string, string]> = [
      ["?accessToken=abc", "?accessToken=[REDACTED]"],
      ["?apiKey=abc", "?apiKey=[REDACTED]"],
      ["?clientSecret=abc", "?clientSecret=[REDACTED]"],
      ["?authCode=abc", "?authCode=[REDACTED]"],
      ["?auth.token=abc", "?auth.token=[REDACTED]"],
      ["?x-api-key=abc", "?x-api-key=[REDACTED]"],
      ["?user_password=abc", "?user_password=[REDACTED]"],
      ["&token=a=b", "&token=[REDACTED]"],
    ];
    for (const [input, expected] of cases) {
      expect(scrubSecrets(input)).toBe(expected);
      expect(scrubSecrets(input)).toBe(referenceScrubSecrets(input));
    }
  });

  test("leaves non-sensitive query parameters unchanged", () => {
    const cases = [
      "?page=1&sort=asc&q=hello",
      "https://example.com/path?page=2&cursor=abc&monkey=banana",
      "?page=a?sig=abc",
      "?page=a&sign=abc",
    ];
    for (const input of cases) {
      expect(scrubSecrets(input)).toBe(input);
      expect(scrubSecrets(input)).toBe(referenceScrubSecrets(input));
    }
  });

  test("handles empty values, fragments, quote boundaries, Unicode whitespace, and repeated separators", () => {
    const cases: Array<[string, string]> = [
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
    ];
    for (const [input, expected] of cases) {
      expect(scrubSecrets(input)).toBe(expected);
      expect(scrubSecrets(input)).toBe(referenceScrubSecrets(input));
    }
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
    const cases: Array<[string, string]> = [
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
    ];
    for (const [input, expected] of cases) {
      expect(scrubSecrets(input)).toBe(expected);
      expect(scrubSecrets(input)).toBe(referenceScrubSecrets(input));
    }
  });

  test("matches reference on mixed-case Bearer variants and gate edge cases", () => {
    const cases: Array<[string, string]> = [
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
    ];
    for (const [input, expected] of cases) {
      expect(scrubSecrets(input)).toBe(expected);
      expect(scrubSecrets(input)).toBe(referenceScrubSecrets(input));
    }
  });
});

  test("requestPinnedTarget supports HEAD while keeping Host authoritative", async () => {
    const seen: Array<{ readonly method?: string; readonly host?: string; readonly marker?: string }> = [];
    const server = http.createServer((req, res) => {
      seen.push({ method: req.method, host: req.headers.host, marker: typeof req.headers["x-marker"] === "string" ? req.headers["x-marker"] : undefined });
      res.writeHead(200, { "Content-Type": "text/plain", "X-Reply": "ok" });
      if (req.method === "HEAD") res.end(); else res.end("hello");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = server.address() as { readonly port: number };
      const expectedHost = "127.0.0.1:" + address.port;
      const target = { url: new URL("http://127.0.0.1:" + address.port + "/path?x=1"), hostname: "127.0.0.1", address: "127.0.0.1", family: 4 };
      const headRes = await requestPinnedTarget(target as any, { Host: "evil.example", "X-Marker": "head" }, undefined, "HEAD");
      expect(headRes.statusCode).toBe(200);
      expect(headRes.headers["x-reply"]).toBe("ok");
      headRes.resume();
      expect(seen).toEqual([{ method: "HEAD", host: expectedHost, marker: "head" }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

describe("scoped permission save patterns", () => {
  test("deriveSafeShellSavePattern scopes clean single commands and fails closed on unsafe, compound, or sensitive commands", () => {
    const cwd = process.cwd();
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

    // Guardrails-specific compound forms not covered by the security property cases
    for (const compound of [
      'Get-Content "$env:APPDATA/file"',
      "echo %APPDATA%",
      "(git status)",
      "git status # trailing comment",
      'git commit -m "unclosed',
      "",
      "   ",
    ]) {
      expect(deriveSafeShellSavePattern(compound, cwd)).toBeUndefined();
    }

    // Sensitive forms not covered by the security property cases
    for (const sensitive of [
      "bun test --config=/etc/hosts",
      "git log --author=sk-ant-api03-1234567890abcdef1234",
    ]) {
      expect(deriveSafeShellSavePattern(sensitive, cwd)).toBeUndefined();
    }

    // Unsafe executables, destructive/exec subcommands, ambiguous flags, and incomplete arity
    for (const unsafe of [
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
      expect(deriveSafeShellSavePattern(unsafe, cwd)).toBeUndefined();
    }
  });

  test("deriveSafeShellSavePattern exempts search pattern tokens while still blocking unsafe targets and flags", () => {
    const cwd = process.cwd();

    expect(deriveSafeShellSavePattern('rg "process\\.env" src/', cwd)).toBe("rg *");
    expect(deriveSafeShellSavePattern('rg "process\\.env\\.[A-Z_]+" src', cwd)).toBe("rg *");
    expect(deriveSafeShellSavePattern('rg "credentials" src/', cwd)).toBe("rg *");
    expect(deriveSafeShellSavePattern('rg "foo/../bar" src/', cwd)).toBe("rg *");
    expect(deriveSafeShellSavePattern('rg -- "/api/v1" src/', cwd)).toBe("rg *");
    expect(deriveSafeShellSavePattern('grep -e "process\\.env" src/index.ts', cwd)).toBe("grep *");
    expect(deriveSafeShellSavePattern('grep --regexp="process\\.env" src/index.ts', cwd)).toBe("grep *");
    expect(deriveSafeShellSavePattern('git grep "process\\.env" src/', cwd)).toBe("git grep *");

    for (const blocked of [
      'rg "process\\.env" .env',
      'rg "process\\.env" ../outside',
      "grep -f .env foo",
      "grep --file=.env foo",
      "rg -g .env foo",
      'git grep "process\\.env" .env',
      "rg --pre evil foo",
      'cat "process\\.env"',
    ]) {
      expect(deriveSafeShellSavePattern(blocked, cwd)).toBeUndefined();
    }
  });
});
