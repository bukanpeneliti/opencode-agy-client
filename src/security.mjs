import path from "node:path";

/**
 * Baseline environment variables safe to preserve for isolated child processes and workers.
 */
export const SAFE_ENV_KEYS = Object.freeze(
  new Set([
    "COMSPEC",
    "HOME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "TEMP",
    "TMP",
    "TMPDIR",
    "TZ",
    "USERPROFILE",
    "WINDIR",
  ]),
);

const SAFE_ENV_KEYS_LOWER = new Set([...SAFE_ENV_KEYS].map((key) => key.toLowerCase()));

/**
 * Returns a sanitized environment object containing only safe OS baseline variables plus `extra`.
 *
 * @param {NodeJS.ProcessEnv} [source]
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
export function buildSanitizedEnv(source = process.env, extra = {}) {
  const isWin = process.platform === "win32";
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string") continue;
    if (isWin ? SAFE_ENV_KEYS_LOWER.has(key.toLowerCase()) : SAFE_ENV_KEYS.has(key)) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Strips non-baseline variables from `process.env` in-place while preserving `extraAllowedKeys`.
 *
 * @param {Iterable<string>} [extraAllowedKeys]
 */
export function sanitizeProcessEnv(extraAllowedKeys = []) {
  const isWin = process.platform === "win32";
  const allowed = new Set(
    isWin
      ? [...SAFE_ENV_KEYS_LOWER, ...[...extraAllowedKeys].map((key) => key.toLowerCase())]
      : [...SAFE_ENV_KEYS, ...extraAllowedKeys],
  );
  for (const key of Object.keys(process.env)) {
    const candidate = isWin ? key.toLowerCase() : key;
    if (!allowed.has(candidate)) {
      delete process.env[key];
    }
  }
}

/**
 * Redacts common credential shapes and any known exact secret values before surfacing output.
 *
 * @param {string} text
 * @param {Iterable<string>} [secrets]
 * @returns {string}
 */
export function scrubSecrets(text, secrets) {
  if (!text) return text;
  let scrubbed = text;
  if (secrets) {
    const values = [...secrets]
      .filter((value) => typeof value === "string" && value.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const value of values) {
      scrubbed = scrubbed.split(value).join("[REDACTED]");
    }
  }
  return scrubbed
    .replace(
      /(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]*?-----END [A-Z ]+-----["']?/gi,
      "[REDACTED]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(authorization|x-api-key)\s*:\s*([^\r\n]+)/gi, (_m, h) => `${h}: [REDACTED]`)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]")
    .replace(/\b1\/\/[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{6,}/g, "[REDACTED]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, "[REDACTED]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{4,}/g, "[REDACTED]")
    .replace(
      /\b(password|passwd|pwd|token|secret|api_key|apikey|access_key|private_key|client_secret|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*["']?[^\s"']+["']?/gi,
      (_match, name) => `${name}=[REDACTED]`,
    );
}

/** Non-secret dotenv template filenames permitted for read access. */
export const ENV_TEMPLATE_BASENAMES = new Set([".env.example", ".env.sample", ".env.template"]);

/** Directory names that store credentials or runtime state and are never readable. */
export const SENSITIVE_DIRECTORIES = new Set([
  ".agy",
  ".antigravity",
  ".aws",
  ".azure",
  ".docker",
  ".gemini",
  ".gnupg",
  ".kube",
  ".secrets",
  ".ssh",
  "credentials",
  "credential",
  "secrets",
  "gcloud",
]);

/** Specific credential filenames blocked from workspace reads and delegated access. */
export const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".envrc",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".vault-token",
  "application_default_credentials.json",
  "credentials",
  "credentials.json",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_rsa",
  "known_hosts",
  "ntuser.dat",
  "oauth_creds.json",
  "secrets.json",
  "service-account.json",
  "service_account.json",
]);

/** Key/certificate/secret container extensions blocked from workspace reads and delegated access. */
export const SENSITIVE_EXTENSIONS = new Set([
  ".jks",
  ".kdbx",
  ".key",
  ".keystore",
  ".mobileconfig",
  ".ovpn",
  ".p12",
  ".pem",
  ".pfx",
]);

/**
 * Checks whether `candidate` resolves within `root`.
 *
 * @param {string} root
 * @param {string} candidate
 * @returns {boolean}
 */
export function isPathInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

/**
 * Checks whether a workspace-relative path targets a sensitive directory or credential file.
 *
 * @param {string} relativePath
 * @param {{ readonly blockGitDir?: boolean }} [options]
 * @returns {boolean}
 */
export function isSensitiveRelativePath(relativePath, options = {}) {
  const normalized = String(relativePath ?? "").replaceAll("\\", "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;

  for (const segment of segments) {
    if (SENSITIVE_DIRECTORIES.has(segment)) return true;
    if (options.blockGitDir && segment === ".git") return true;
    if ((segment === ".env" || segment.startsWith(".env.")) && !ENV_TEMPLATE_BASENAMES.has(segment)) {
      return true;
    }
    if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(segment)) {
      return true;
    }
  }

  const base = segments[segments.length - 1];
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (/^(?:service[-_]?account|token).+\.json$/i.test(base) || base === "token.json") return true;
  for (const ext of SENSITIVE_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }
  return false;
}

/**
 * Checks whether an OpenCode permission resource string references a sensitive URL, credential, or path.
 *
 * @param {string} resource
 * @returns {boolean}
 */
export function isSensitiveResource(resource) {
  let value = String(resource ?? "").trim();
  if (!value) return false;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (
        url.username ||
        url.password ||
        /[?&](?:token|secret|key|password|signature)=/i.test(url.search)
      ) {
        return true;
      }
      value = url.pathname;
    } catch {
      return false;
    }
  } else if (/^file:\/\//i.test(value)) {
    try {
      value = decodeURIComponent(new URL(value).pathname);
    } catch {
      return true;
    }
  }
  const norm = value.replaceAll("\\", "/").toLowerCase();
  if (
    norm === "/etc/shadow" ||
    norm === "/etc/passwd" ||
    norm.includes("/appdata/local/microsoft/credentials") ||
    norm.includes("/appdata/roaming/microsoft/credentials")
  ) {
    return true;
  }
  return isSensitiveRelativePath(norm, { blockGitDir: true });
}
