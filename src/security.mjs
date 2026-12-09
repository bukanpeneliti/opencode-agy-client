import path from "node:path";

/** Baseline environment variables safe to preserve for isolated child processes and workers. */
export const SAFE_ENV_KEYS = Object.freeze(
  new Set([
    "COMSPEC", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "PATH", "PATHEXT",
    "SystemRoot", "TEMP", "TMP", "TMPDIR", "TZ", "USERPROFILE", "WINDIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
  ]),
);
const SAFE_ENV_KEYS_LOWER = new Set([...SAFE_ENV_KEYS].map((k) => k.toLowerCase()));

function isAllowedEnvKey(key, extraLowerSet, extraSet) {
  return process.platform === "win32"
    ? SAFE_ENV_KEYS_LOWER.has(key.toLowerCase()) || extraLowerSet?.has(key.toLowerCase())
    : SAFE_ENV_KEYS.has(key) || extraSet?.has(key);
}

/** Returns a sanitized environment object containing only safe OS baseline variables plus `extra`. */
export function buildSanitizedEnv(source = process.env, extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string" && isAllowedEnvKey(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === "string") env[key] = value;
  }
  return env;
}

/** Strips non-baseline variables from `process.env` in-place while preserving `extraAllowedKeys`. */
export function sanitizeProcessEnv(extraAllowedKeys = []) {
  const extraSet = new Set(extraAllowedKeys);
  const extraLowerSet = new Set([...extraSet].map((k) => k.toLowerCase()));
  for (const key of Object.keys(process.env)) {
    if (!isAllowedEnvKey(key, extraLowerSet, extraSet)) delete process.env[key];
  }
}

/** Redacts common credential shapes and any known exact secret values before surfacing output. */
export function scrubSecrets(text, secrets) {
  if (!text) return text;
  let scrubbed = text;
  if (secrets) {
    const values = [...secrets]
      .filter((v) => typeof v === "string" && v.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const value of values) scrubbed = scrubbed.split(value).join("[REDACTED]");
  }
  return scrubbed
    .replace(/(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]{0,16384}?-----END [A-Z ]+-----["']?/gi, "[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(authorization|proxy-authorization|x-api-key|cookie|set-cookie)\s*:\s*([^\r\n]+)/gi, (_m, h) => `${h}: [REDACTED]`)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]")
    .replace(/\b1\/\/[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{6,}/g, "[REDACTED]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, "[REDACTED]")
    .replace(/\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/g, "[REDACTED]")
    .replace(/\bnpm_[A-Za-z0-9]{16,}\b/g, "[REDACTED]")
    .replace(/\bhf_[A-Za-z0-9]{16,}\b/g, "[REDACTED]")
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{4,}/g, "[REDACTED]")
    .replace(
      /\b(password|passwd|pwd|token|secret|api_key|apikey|access_key|private_key|client_secret|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*["']?[^\s"']+["']?/gi,
      (_m, name) => `${name}=[REDACTED]`,
    );
}

export const ENV_TEMPLATE_BASENAMES = new Set([".env.example", ".env.sample", ".env.template"]);
export const SENSITIVE_DIRECTORIES = new Set([
  ".agy", ".antigravity", ".aws", ".azure", ".docker", ".gemini", ".gnupg",
  ".kube", ".secrets", ".ssh", "credentials", "credential", "secrets", "gcloud",
]);
export const SENSITIVE_BASENAMES = new Set([
  ".env", ".envrc", ".git-credentials", ".htpasswd", ".my.cnf", ".netrc", ".npmrc", ".pgpass", ".pypirc", ".vault-token",
  "application_default_credentials.json", "auth.json", "credentials", "credentials.json", "id_dsa",
  "id_ecdsa", "id_ed25519", "id_rsa", "known_hosts", "ntuser.dat", "oauth_creds.json",
  "secrets.json", "service-account.json", "service_account.json",
]);
export const SENSITIVE_EXTENSIONS = new Set([
  ".jks", ".kdbx", ".key", ".keystore", ".mobileconfig", ".ovpn", ".p12", ".p8", ".pem", ".pfx", ".ppk", ".tfvars",
]);

/** Checks whether `candidate` resolves within `root`. */
export function isPathInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Checks whether a workspace-relative path targets a sensitive directory or credential file. */
export function isSensitiveRelativePath(relativePath, options = {}) {
  let normalizedPath = String(relativePath ?? "").replaceAll("\\", "/");
  if (options.allowDrivePrefix === true) {
    normalizedPath = normalizedPath.replace(/^\/?[a-z]:\//i, "");
  }
  const segments = normalizedPath.toLowerCase().split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const hasParentTraversal = segments.includes("..");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (options.blockColonSegments === true && seg.includes(":")) return true;
    const parts = seg.includes(":") ? seg.split(":").filter(Boolean) : [seg];
    for (const part of parts) {
      const normalizedSeg = part.replace(/[. ]+$/, "");
      if (
        normalizedSeg === ".gemini" &&
        !hasParentTraversal &&
        segments[i + 1] === "config" &&
        segments[i + 2] === "skills"
      ) {
        continue;
      }
      if (SENSITIVE_DIRECTORIES.has(normalizedSeg)) return true;
      if (options.blockGitDir && normalizedSeg === ".git") return true;
      if ((normalizedSeg === ".env" || normalizedSeg.startsWith(".env.")) && !ENV_TEMPLATE_BASENAMES.has(normalizedSeg)) return true;
      if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(normalizedSeg)) return true;
    }
  }
  const lastSeg = segments[segments.length - 1];
  const baseCandidates = (lastSeg.includes(":") ? lastSeg.split(":").filter(Boolean) : [lastSeg]).map((p) => p.replace(/[. ]+$/, ""));
  for (const base of baseCandidates) {
    if (SENSITIVE_BASENAMES.has(base)) return true;
    if (/^terraform\.tfstate(?:\.|$)/i.test(base)) return true;
    if (/^(?:service[-_]?account|token).+\.json$/i.test(base) || base === "token.json") return true;
    for (const ext of SENSITIVE_EXTENSIONS) {
      if (base.endsWith(ext)) return true;
    }
  }
  return false;
}

/** Checks whether an OpenCode permission resource string references a sensitive URL, credential, or path. */
export function isSensitiveResource(resource) {
  let value = String(resource ?? "").trim();
  if (!value) return false;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.username || url.password || /[?&](?:token|secret|key|password|signature)=/i.test(url.search)) {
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
    norm.includes("/appdata/roaming/microsoft/credentials") ||
    /^\/proc\/[^/]+\/environ$/i.test(norm) ||
    /\/proc\/[^/]+\/environ$/i.test(norm)
  ) {
    return true;
  }
  return isSensitiveRelativePath(norm, { blockGitDir: true, allowDrivePrefix: true });
}
