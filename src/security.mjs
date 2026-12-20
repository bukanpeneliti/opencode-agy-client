import path from "node:path";

const SAFE_ENV_KEYS = Object.freeze(
  new Set([
    "COMSPEC", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "PATH", "PATHEXT",
    "SystemRoot", "TEMP", "TMP", "TMPDIR", "TZ", "USERPROFILE", "WINDIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
  ]),
);
const SAFE_ENV_KEYS_LOWER = new Set([...SAFE_ENV_KEYS].map((k) => k.toLowerCase()));
const SENSITIVE_QUERY_WORDS = new Set(["token", "secret", "password", "passwd", "pwd", "key", "signature", "sig", "credential", "credentials", "auth", "authorization", "apikey", "jwt", "bearer"]);
const SENSITIVE_QUERY_NAME_CACHE_LIMIT = 2048;
const sensitiveQueryNameCache = new Map();
const isSensitiveQueryName = (name) => {
  const cached = sensitiveQueryNameCache.get(name);
  if (cached !== undefined) return cached;
  const result = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some((w) => SENSITIVE_QUERY_WORDS.has(w));
  if (sensitiveQueryNameCache.size >= SENSITIVE_QUERY_NAME_CACHE_LIMIT) sensitiveQueryNameCache.clear();
  sensitiveQueryNameCache.set(name, result);
  return result;
};
const SHELL_PORT_VAR_URL_RE =
  /^(https?:\/\/(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)):(?:\$(?:\{(?:env:)?([a-z_][a-z0-9_]*)\}|(?:env:)?([a-z_][a-z0-9_]*))|%([a-z_][a-z0-9_]*)%)(?=$|[/?#])/i;

function isAllowedEnvKey(key, extraLowerSet, extraSet) {
  return process.platform === "win32"
    ? SAFE_ENV_KEYS_LOWER.has(key.toLowerCase()) || extraLowerSet?.has(key.toLowerCase())
    : SAFE_ENV_KEYS.has(key) || extraSet?.has(key);
}

export function buildSanitizedEnv(source = process.env, extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(source)) if (typeof value === "string" && isAllowedEnvKey(key)) env[key] = value;
  for (const [key, value] of Object.entries(extra)) if (typeof value === "string") env[key] = value;
  return env;
}

export function sanitizeProcessEnv(extraAllowedKeys = []) {
  const extraSet = new Set(extraAllowedKeys);
  const extraLowerSet = new Set([...extraSet].map((k) => k.toLowerCase()));
  for (const key of Object.keys(process.env)) if (!isAllowedEnvKey(key, extraLowerSet, extraSet)) delete process.env[key];
}

const sortedSecretsCache = new WeakMap();

function sortedSecretsFor(secrets) {
  if (!secrets) return undefined;
  const isArray = Array.isArray(secrets);
  const isSet = !isArray && secrets instanceof Set;
  if (isArray || isSet) {
    const cached = sortedSecretsCache.get(secrets);
    if (cached) {
      const matches = isArray
        ? cached.raw.length === secrets.length && cached.raw.every((v, i) => v === secrets[i])
        : cached.raw.length === secrets.size && cached.raw.every((v) => secrets.has(v));
      if (matches) return cached.sorted;
    }
    const raw = [...secrets];
    const sorted = raw.filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length);
    sortedSecretsCache.set(secrets, { raw, sorted });
    return sorted;
  }
  return [...secrets].filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length);
}

export const PEM_TRIGGER_RE = /-----BEGIN/i;
export const SECRET_ENV_KEY_RE = /(?:key|token|secret|pass|pwd|auth|credential|cookie|private|bearer|session)/i;
const BEARER_TRIGGER_RE = /\bBearer\s/i;
const AUTH_HEADER_TRIGGER_RE = /\b(?:authorization|proxy-authorization|x-api-key|cookie|set-cookie)\s*:/i;
const KEY_VALUE_TRIGGER_RE = /\b(?:password|passwd|pwd|token|secret|api_key|apikey|access_key|private_key|client_secret|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]/i;
const SECRET_PREFIXES = [
  "eyJ", "ya29.", "1//", "sk-", "AIza",
  "ghp_", "gho_", "ghu_", "ghs_", "ghr_",
  "github_pat_", "sk_live_", "sk_test_", "npm_", "hf_",
  "glpat-", "AKIA", "ASIA",
  "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-",
];
const SECRET_PREFIX_RE = new RegExp(SECRET_PREFIXES.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));
const URL_USERINFO_PRECHECK_RE = /\/\/[^\s/@]+@/;

/** Returns true if `text` matches any built-in secret trigger checked by `scrubSecrets`. */
export function mightContainSecret(text) {
  if (!text) return false;
  if (
    PEM_TRIGGER_RE.test(text) ||
    (text.includes("://") && text.includes("@")) ||
    text.includes("?") ||
    text.includes("&") ||
    BEARER_TRIGGER_RE.test(text) ||
    AUTH_HEADER_TRIGGER_RE.test(text) ||
    KEY_VALUE_TRIGGER_RE.test(text)
  ) {
    return true;
  }
  for (const prefix of SECRET_PREFIXES) {
    if (text.includes(prefix)) return true;
  }
  return false;
}

/** Returns the largest byte offset `<= maxBytes` that does not split a UTF-8 sequence in `buffer`. */
export function utf8SafePrefixEnd(buffer, maxBytes) {
  let end = Math.min(Math.max(0, maxBytes), buffer.byteLength);
  if (end === 0) return 0;
  if (end < buffer.byteLength) {
    while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  }
  if (end === 0) return 0;
  let seqStart = end - 1;
  while (seqStart >= 0 && seqStart >= end - 4 && (buffer[seqStart] & 0xc0) === 0x80) seqStart -= 1;
  if (seqStart >= 0) {
    const lead = buffer[seqStart];
    const expectedLen =
      lead < 0x80 ? 1
      : (lead & 0xe0) === 0xc0 ? 2
      : (lead & 0xf0) === 0xe0 ? 3
      : (lead & 0xf8) === 0xf0 ? 4
      : 0;
    if (expectedLen > 0 && seqStart + expectedLen > end) end = seqStart;
  }
  return end;
}

/** Returns the smallest byte offset `>= buffer.byteLength - maxBytes` that does not split a UTF-8 sequence in `buffer`. */
export function utf8SafeSuffixStart(buffer, maxBytes) {
  let start = Math.max(0, buffer.byteLength - Math.max(0, maxBytes));
  while (start < buffer.byteLength && (buffer[start] & 0xc0) === 0x80) start += 1;
  return start;
}

function redactSensitiveQueryParams(text) {
  let out = null;
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const sep = text.charCodeAt(i);
    if (sep !== 63 && sep !== 38) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < text.length) {
      const c = text.charCodeAt(j);
      if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46 || c === 45)) break;
      j += 1;
    }
    if (j === i + 1 || text.charCodeAt(j) !== 61) {
      i = j;
      continue;
    }
    const valueStart = j + 1;
    let k = valueStart;
    while (k < text.length) {
      const c = text.charCodeAt(k);
      const valueChar = c > 32 && c < 127
        ? c !== 34 && c !== 35 && c !== 38 && c !== 39
        : c <= 32
          ? !(c === 32 || (c >= 9 && c <= 13))
          : !/\s/.test(text[k]);
      if (!valueChar) break;
      k += 1;
    }
    if (k > valueStart && isSensitiveQueryName(text.slice(i + 1, j))) {
      out = (out ?? "") + text.slice(last, valueStart) + "[REDACTED]";
      last = k;
    }
    i = k;
  }
  return out === null ? text : out + text.slice(last);
}

function scrubDeepWithSorted(value, sorted) {
  if (typeof value === "string") return scrubSecretsWithSorted(value, sorted);
  if (Array.isArray(value)) return value.map((item) => scrubDeepWithSorted(item, sorted));
  if (typeof value !== "object" || value === null) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    const scrubbedKey = scrubSecretsWithSorted(key, sorted);
    const scrubbedVal = scrubDeepWithSorted(value[key], sorted);
    if (scrubbedKey === "__proto__") {
      Object.defineProperty(out, scrubbedKey, { value: scrubbedVal, enumerable: true, writable: true, configurable: true });
    } else {
      out[scrubbedKey] = scrubbedVal;
    }
  }
  return out;
}

/** Recursively scrubs secrets from strings, arrays, and object keys and values. */
export function scrubDeepValue(value, secrets) {
  return scrubDeepWithSorted(value, sortedSecretsFor(secrets));
}

export function scrubSecrets(text, secrets) {
  if (!text) return text;
  return scrubSecretsWithSorted(text, sortedSecretsFor(secrets));
}

function scrubSecretsWithSorted(text, sorted) {
  if (!text) return text;
  let scrubbed = text;
  let longLower;
  let longLowerSource;
  if (sorted) {
    for (const v of sorted) {
      if (scrubbed.includes(v)) scrubbed = scrubbed.split(v).join("[REDACTED]");
    }
  }
  if (PEM_TRIGGER_RE.test(scrubbed)) {
    scrubbed = scrubbed.replace(/(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]{0,16384}?-----END [A-Z ]+-----["']?/gi, "[REDACTED]");
  }
  if (scrubbed.includes("://") && scrubbed.includes("@") && URL_USERINFO_PRECHECK_RE.test(scrubbed)) {
    scrubbed = scrubbed.replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@]+)(?::([^/\s@]+))?@/gi, (_m, scheme, _user, password) =>
      password === undefined ? `${scheme}[REDACTED]@` : `${scheme}[REDACTED]:[REDACTED]@`,
    );
  }
  if (scrubbed.includes("?") || scrubbed.includes("&")) {
    scrubbed = redactSensitiveQueryParams(scrubbed);
  }
  if (BEARER_TRIGGER_RE.test(scrubbed)) {
    scrubbed = scrubbed.replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");
  }
  if (scrubbed.includes(":")) {
    let authCandidate = true;
    if (scrubbed.length > 256) {
      longLower = scrubbed.toLowerCase();
      longLowerSource = scrubbed;
      authCandidate =
        longLower.includes("authorization") || longLower.includes("cookie") || longLower.includes("x-api-key");
    }
    if (authCandidate && AUTH_HEADER_TRIGGER_RE.test(scrubbed)) {
      scrubbed = scrubbed.replace(/\b(authorization|proxy-authorization|x-api-key|cookie|set-cookie)\s*:\s*([^\r\n]+)/gi, (_m, h) => `${h}: [REDACTED]`);
    }
  }
  if (SECRET_PREFIX_RE.test(scrubbed)) {
    if (scrubbed.includes("eyJ")) scrubbed = scrubbed.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]");
    if (scrubbed.includes("ya29.")) scrubbed = scrubbed.replace(/\bya29\.[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]");
    if (scrubbed.includes("1//")) scrubbed = scrubbed.replace(/\b1\/\/[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]");
    if (scrubbed.includes("sk-")) scrubbed = scrubbed.replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "[REDACTED]");
    if (scrubbed.includes("AIza")) scrubbed = scrubbed.replace(/\bAIza[0-9A-Za-z_-]{6,}/g, "[REDACTED]");
    if (scrubbed.includes("ghp_") || scrubbed.includes("gho_") || scrubbed.includes("ghu_") || scrubbed.includes("ghs_") || scrubbed.includes("ghr_")) {
      scrubbed = scrubbed.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g, "[REDACTED]");
    }
    if (scrubbed.includes("github_pat_")) scrubbed = scrubbed.replace(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, "[REDACTED]");
    if (scrubbed.includes("sk_live_") || scrubbed.includes("sk_test_")) {
      scrubbed = scrubbed.replace(/\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/g, "[REDACTED]");
    }
    if (scrubbed.includes("npm_") || scrubbed.includes("hf_")) {
      scrubbed = scrubbed.replace(/\b(?:npm|hf)_[A-Za-z0-9]{16,}\b/g, "[REDACTED]");
    }
    if (scrubbed.includes("glpat-")) scrubbed = scrubbed.replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]");
    if (scrubbed.includes("AKIA") || scrubbed.includes("ASIA")) {
      scrubbed = scrubbed.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]");
    }
    if (scrubbed.includes("xoxb-") || scrubbed.includes("xoxa-") || scrubbed.includes("xoxp-") || scrubbed.includes("xoxr-") || scrubbed.includes("xoxs-")) {
      scrubbed = scrubbed.replace(/\bxox[baprs]-[A-Za-z0-9-]{4,}/g, "[REDACTED]");
    }
  }
  if (scrubbed.includes(":") || scrubbed.includes("=")) {
    let keyValueCandidate = true;
    if (scrubbed.length > 256) {
      if (longLowerSource !== scrubbed) {
        longLower = scrubbed.toLowerCase();
        longLowerSource = scrubbed;
      }
      keyValueCandidate =
        longLower.includes("password") ||
        longLower.includes("passwd") ||
        longLower.includes("pwd") ||
        longLower.includes("token") ||
        longLower.includes("secret") ||
        longLower.includes("_key") ||
        longLower.includes("apikey");
    }
    if (keyValueCandidate && KEY_VALUE_TRIGGER_RE.test(scrubbed)) {
      scrubbed = scrubbed.replace(
        /\b(password|passwd|pwd|token|secret|api_key|apikey|access_key|private_key|client_secret|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|`(?:[^`\\\r\n]|\\.)*`|["'`][^\s]*|[^\s"'`{}()[\],;][^\s"'`]*)/gi,
        (_m, name) => `${name}=[REDACTED]`,
      );
    }
  }
  return scrubbed;
}

const ENV_TEMPLATE_BASENAMES = new Set([".env.example", ".env.sample", ".env.template"]);
const SENSITIVE_DIRECTORIES = new Set([".agy", ".antigravity", ".aws", ".azure", ".docker", ".gemini", ".gnupg", ".kube", ".secrets", ".ssh", "credentials", "credential", "secrets", "gcloud"]);
const SENSITIVE_BASENAMES = new Set([
  ".env", ".envrc", ".git-credentials", ".htpasswd", ".my.cnf", ".netrc", ".npmrc", ".pgpass", ".pypirc", ".vault-token",
  "application_default_credentials.json", "auth.json", "credentials", "credentials.json", "id_dsa", "id_ecdsa",
  "id_ed25519", "id_rsa", "known_hosts", "ntuser.dat", "oauth_creds.json", "secrets.json", "service-account.json", "service_account.json",
]);
const SENSITIVE_EXTENSIONS = new Set([".jks", ".kdbx", ".key", ".keystore", ".mobileconfig", ".ovpn", ".p12", ".p8", ".pem", ".pfx", ".ppk", ".tfvars"]);

export function isPathInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function isSensitiveRelativePath(relativePath, options = {}) {
  let norm = String(relativePath ?? "").replaceAll("\\", "/");
  if (options.allowDrivePrefix === true) norm = norm.replace(/^\/?[a-z]:\//i, "");
  const segments = norm.toLowerCase().split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const hasTraversal = segments.includes("..");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (options.blockColonSegments === true && seg.includes(":")) return true;
    for (const part of seg.includes(":") ? seg.split(":").filter(Boolean) : [seg]) {
      const s = part.replace(/[. ]+$/, "");
      if (s === ".gemini" && !hasTraversal && segments[i + 1] === "config" && segments[i + 2] === "skills") continue;
      if (SENSITIVE_DIRECTORIES.has(s) || (options.blockGitDir && s === ".git")) return true;
      if ((s === ".env" || s.startsWith(".env.")) && !ENV_TEMPLATE_BASENAMES.has(s)) return true;
      if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(s)) return true;
    }
  }
  const last = segments[segments.length - 1];
  for (const part of last.includes(":") ? last.split(":").filter(Boolean) : [last]) {
    const base = part.replace(/[. ]+$/, "");
    const dot = base.lastIndexOf(".");
    if (
      SENSITIVE_BASENAMES.has(base) ||
      /^terraform\.tfstate(?:\.|$)/i.test(base) ||
      /^(?:service[-_]?account|token).+\.json$/i.test(base) ||
      base === "token.json" ||
      (dot >= 0 && SENSITIVE_EXTENSIONS.has(base.slice(dot)))
    ) {
      return true;
    }
  }
  return false;
}

export function isSensitiveResource(resource) {
  let value = String(resource ?? "").trim();
  if (!value) return false;
  if (/^https?:\/\//i.test(value)) {
    const portVarMatch = SHELL_PORT_VAR_URL_RE.exec(value);
    const portVarName = portVarMatch ? (portVarMatch[2] ?? portVarMatch[3] ?? portVarMatch[4] ?? "") : "";
    const parseable = portVarMatch && portVarName && !isSensitiveQueryName(portVarName)
      ? `${portVarMatch[1]}:0${value.slice(portVarMatch[0].length)}`
      : value;
    try {
      const url = new URL(parseable);
      if (url.username || url.password) return true;
      for (const name of url.searchParams.keys()) {
        if (isSensitiveQueryName(name)) {
          return true;
        }
      }
      try {
        value = decodeURIComponent(url.pathname);
      } catch {
        value = url.pathname;
      }
    } catch {
      return true;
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
    /\/proc\/[^/]+\/environ$/i.test(norm)
  ) {
    return true;
  }
  return isSensitiveRelativePath(norm, { blockGitDir: true, allowDrivePrefix: true });
}
