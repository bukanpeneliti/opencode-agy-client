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
  if (cached !== undefined) {
    sensitiveQueryNameCache.delete(name);
    sensitiveQueryNameCache.set(name, cached);
    return cached;
  }
  const result = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some((w) => SENSITIVE_QUERY_WORDS.has(w));
  if (sensitiveQueryNameCache.size >= SENSITIVE_QUERY_NAME_CACHE_LIMIT) sensitiveQueryNameCache.delete(sensitiveQueryNameCache.keys().next().value);
  sensitiveQueryNameCache.set(name, result);
  return result;
};
const decodeQueryName = (name) => {
  if (!name.includes("%")) return name;
  try { return decodeURIComponent(name); } catch { return name; }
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
  if (isArray || secrets instanceof Set) {
    const cached = sortedSecretsCache.get(secrets);
    if (cached) {
      const matches = isArray
        ? cached.raw.length === secrets.length && cached.raw.every((v, i) => v === secrets[i])
        : cached.raw.length === secrets.size && cached.raw.every((v) => secrets.has(v));
      if (matches) return cached.sorted;
    }
    const raw = [...secrets], sorted = raw.filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length);
    sortedSecretsCache.set(secrets, { raw, sorted });
    return sorted;
  }
  return [...secrets].filter((s) => typeof s === "string" && s.length > 0).sort((a, b) => b.length - a.length);
}

export const PEM_TRIGGER_RE = /-----BEGIN/i;
export const SECRET_ENV_KEY_RE = /(?:key|token|secret|pass|pwd|auth|credential|cookie|private|bearer|session)/i;
const BEARER_TRIGGER_RE = /\bBearer\s/i;
const AUTH_HEADER_TRIGGER_RE = /\b(?:authorization|proxy-authorization|x-api-key|cookie|set-cookie)\s*:/i;
const KEY_VALUE_TRIGGER_RE = /\b(?:password|passwd|pwd|token|secret|api[-_]key|apikey|access[-_]key|private[-_]key|client[-_]secret|accessToken|clientSecret|privateKey|refreshToken|authToken|secretKey|accessKey|[A-Z0-9_-]+[-_](?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]/i;
const SECRET_PREFIX_RULES = [
  [["eyJ"], /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  [["ya29."], /\bya29\.[A-Za-z0-9._-]{10,}\b/g],
  [["1//"], /\b1\/\/[A-Za-z0-9._-]{10,}\b/g],
  [["sk-"], /\bsk-[A-Za-z0-9_-]{10,}/g],
  [["AIza"], /\bAIza[0-9A-Za-z_-]{6,}/g],
  [["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g],
  [["github_pat_"], /\bgithub_pat_[A-Za-z0-9_]{22,}/g],
  [["sk_live_", "sk_test_"], /\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/g],
  [["npm_", "hf_"], /\b(?:npm|hf)_[A-Za-z0-9]{16,}\b/g],
  [["glpat-"], /\bglpat-[A-Za-z0-9_-]{16,}\b/g],
  [["AKIA", "ASIA"], /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  [["xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"], /\bxox[baprs]-[A-Za-z0-9-]{4,}/g],
];
const SECRET_PREFIXES_SOURCE = SECRET_PREFIX_RULES.flatMap(([tokens]) => tokens).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const NON_PUNCT_TRIGGER_RE = new RegExp(`-----[Bb][Ee][Gg][Ii][Nn]|\\b[Bb][Ee][Aa][Rr][Ee][Rr]\\s|${SECRET_PREFIXES_SOURCE}`);

const URL_USERINFO_PRECHECK_RE = /\/\/[^\s/?#@]+@/;
const QUERY_PARAM_ASSIGN_RE = /[?&](?:[A-Za-z0-9_.+~-]|%[0-9A-Fa-f]{2}|[\x5B\x5D])+=/;
const AUTH_HEADER_HINT_RE = /authorization|cookie|x-api-key/i;
const KEY_VALUE_HINT_RE = /password|passwd|pwd|token|secret|[-_]key|apikey|accessToken|clientSecret|privateKey|refreshToken|authToken|secretKey|accessKey/i;

/** Returns true if `text` matches any built-in secret trigger checked by `scrubSecrets`. */
export function mightContainSecret(text) {
  if (!text) return false;
  return (
    NON_PUNCT_TRIGGER_RE.test(text) ||
    (text.includes("://") && text.includes("@") && URL_USERINFO_PRECHECK_RE.test(text)) ||
    ((text.includes("?") || text.includes("&")) && QUERY_PARAM_ASSIGN_RE.test(text)) ||
    AUTH_HEADER_TRIGGER_RE.test(text) ||
    KEY_VALUE_TRIGGER_RE.test(text)
  );
}

/** Returns the largest byte offset `<= maxBytes` that does not split a UTF-8 sequence in `buffer`. */
export function utf8SafePrefixEnd(buffer, maxBytes) {
  let end = Math.min(Math.max(0, maxBytes), buffer.byteLength);
  if (end === 0) return 0;
  if (end < buffer.byteLength) while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  if (end === 0) return 0;
  let seqStart = end - 1;
  while (seqStart >= 0 && seqStart >= end - 4 && (buffer[seqStart] & 0xc0) === 0x80) seqStart -= 1;
  if (seqStart >= 0) {
    const lead = buffer[seqStart];
    const expectedLen = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 0;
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

/** Returns the longest prefix of `str` fitting within `maxBytes` UTF-8 bytes without splitting code points. */
export function trimUtf8(str, maxBytes) {
  if (maxBytes <= 0 || !str) return "";
  let end = str.length > maxBytes ? maxBytes : str.length;
  if (end > 0 && end < str.length && str.charCodeAt(end - 1) >= 0xd800 && str.charCodeAt(end - 1) <= 0xdbff && str.charCodeAt(end) >= 0xdc00 && str.charCodeAt(end) <= 0xdfff) end -= 1;
  const capped = end < str.length ? str.slice(0, end) : str;
  if (capped.length * 3 <= maxBytes) return capped;
  const buf = Buffer.from(capped, "utf8");
  return buf.byteLength <= maxBytes ? capped : buf.subarray(0, utf8SafePrefixEnd(buf, maxBytes)).toString("utf8");
}

/** Returns the longest suffix of `str` fitting within `maxBytes` UTF-8 bytes without splitting code points. */
export function trimUtf8Tail(str, maxBytes) {
  if (maxBytes <= 0 || !str) return "";
  let start = str.length > maxBytes ? str.length - maxBytes : 0;
  if (start > 0 && start < str.length && str.charCodeAt(start - 1) >= 0xd800 && str.charCodeAt(start - 1) <= 0xdbff && str.charCodeAt(start) >= 0xdc00 && str.charCodeAt(start) <= 0xdfff) start += 1;
  const capped = start > 0 ? str.slice(start) : str;
  if (capped.length * 3 <= maxBytes) return capped;
  const buf = Buffer.from(capped, "utf8");
  return buf.byteLength <= maxBytes ? capped : buf.subarray(utf8SafeSuffixStart(buf, maxBytes)).toString("utf8");
}

/** Truncates `body` in the middle around `marker` within `maxBytes` UTF-8 bytes; returns `trimUtf8(marker, maxBytes)` when `marker` leaves no room. */
export function truncateMiddleUtf8(body, maxBytes, marker) {
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const avail = Math.max(0, maxBytes - markerBytes);
  if (avail === 0) return trimUtf8(marker, maxBytes);
  const headBudget = Math.floor(avail / 2);
  const tailBudget = avail - headBudget;
  return `${trimUtf8(body, headBudget)}${marker}${trimUtf8Tail(body, tailBudget)}`;
}

/** Returns `text` unchanged if it fits within `maxBytes` UTF-8 bytes, or truncates the middle around `marker` (or truncates `text` when `maxBytes <= markerBytes`). */
export function truncateUtf8(text, maxBytes, marker = "\n...[truncated middle]...\n") {
  const limit = Math.max(0, maxBytes);
  if (text.length * 3 <= limit || Buffer.byteLength(text, "utf8") <= limit) return text;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (limit <= markerBytes) return trimUtf8(text, limit);
  const contentBudget = limit - markerBytes;
  const headBudget = Math.ceil(contentBudget / 2);
  const tailBudget = contentBudget - headBudget;
  return `${trimUtf8(text, headBudget)}${marker}${trimUtf8Tail(text, tailBudget)}`;
}

function redactSensitiveQueryParams(text) {
  let out = null, last = 0, i = 0, sep;
  const length = text.length, sepRe = /[?&]/g, nameRe = /(?:%[0-9A-Fa-f]{2}|[\w.\-\[\]+~])+/y;
  while ((sepRe.lastIndex = i, sep = sepRe.exec(text))) {
    i = sep.index;
    nameRe.lastIndex = i + 1;
    const nameMatch = nameRe.exec(text);
    const j = i + 1 + (nameMatch ? nameMatch[0].length : 0);
    if (j === i + 1 || text.charCodeAt(j) !== 61) {
      i = j;
      continue;
    }
    const valueStart = j + 1;
    let k = valueStart;
    while (k < length) {
      const c = text.charCodeAt(k);
      if (c === 92 && k + 1 < length) {
        const next = text.charCodeAt(k + 1);
        if (next !== 10 && next !== 13 && next !== 0x2028 && next !== 0x2029) { k += 2; continue; }
      }
      const valueChar = c > 32 && c < 127 ? c !== 34 && c !== 35 && c !== 38 && c !== 39 : c <= 32 ? c !== 32 && (c < 9 || c > 13) : !/\s/.test(text[k]);
      if (!valueChar) break;
      k += 1;
    }
    if (k > valueStart && isSensitiveQueryName(decodeQueryName(text.slice(i + 1, j)))) {
      out = (out ?? "") + text.slice(last, valueStart) + "[REDACTED]";
      last = k;
    }
    i = k;
  }
  return out === null ? text : out + text.slice(last);
}

function scrubDeepWithSorted(value, sorted, seen = new WeakSet(), depth = 0) {
  if (typeof value === "string") return scrubSecretsWithSorted(value, sorted);
  if (typeof value !== "object" || value === null || value instanceof Date || ArrayBuffer.isView(value)) return value;
  if (depth >= 64) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";
  const isArray = Array.isArray(value), proto = isArray ? undefined : Object.getPrototypeOf(value);
  if (!isArray && proto !== Object.prototype && proto !== null) return value;
  seen.add(value);
  try {
    if (isArray) return value.map((item) => scrubDeepWithSorted(item, sorted, seen, depth + 1));
    const out = {};
    for (const key of Object.keys(value)) {
      const scrubbedKey = scrubSecretsWithSorted(key, sorted), scrubbedVal = scrubDeepWithSorted(value[key], sorted, seen, depth + 1);
      if (scrubbedKey === "__proto__") Object.defineProperty(out, scrubbedKey, { value: scrubbedVal, enumerable: true, writable: true, configurable: true });
      else out[scrubbedKey] = scrubbedVal;
    }
    return out;
  } finally {
    seen.delete(value);
  }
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
  if (sorted) {
    for (const v of sorted) {
      if (scrubbed.includes(v)) scrubbed = scrubbed.split(v).join("[REDACTED]");
    }
  }
  const hasColon = scrubbed.includes(":");
  const hasColonOrEq = hasColon || scrubbed.includes("=");
  const hasQuerySep = scrubbed.includes("?") || scrubbed.includes("&");
  const hasNonPunctTrigger = NON_PUNCT_TRIGGER_RE.test(scrubbed);
  if (!hasColonOrEq && !hasQuerySep && !hasNonPunctTrigger) return scrubbed;
  if (hasNonPunctTrigger && PEM_TRIGGER_RE.test(scrubbed)) {
    scrubbed = scrubbed.replace(/(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]{0,16384}?-----END [A-Z ]+-----["']?/gi, "[REDACTED]");
  }
  if (hasColon && scrubbed.includes("@") && scrubbed.includes("://") && URL_USERINFO_PRECHECK_RE.test(scrubbed)) {
    scrubbed = scrubbed.replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s?#:]*)(?::([^/\s?#]*))?@/gi, (match, scheme, user, password) =>
      !user && !password ? match : password === undefined ? `${scheme}[REDACTED]@` : `${scheme}[REDACTED]:[REDACTED]@`,
    );
  }
  if (hasQuerySep) {
    scrubbed = redactSensitiveQueryParams(scrubbed);
  }
  if (hasNonPunctTrigger && BEARER_TRIGGER_RE.test(scrubbed)) {
    scrubbed = scrubbed.replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]");
  }
  if (hasColon && (scrubbed.length <= 256 || AUTH_HEADER_HINT_RE.test(scrubbed))) {
    scrubbed = scrubbed.replace(/\b(authorization|proxy-authorization|x-api-key|cookie|set-cookie)\s*:\s*([^\r\n]+)/gi, (_m, h) => `${h}: [REDACTED]`);
  }
  if (hasNonPunctTrigger) {
    for (const [tokens, re] of SECRET_PREFIX_RULES) {
      if (tokens.some((t) => scrubbed.includes(t))) scrubbed = scrubbed.replace(re, "[REDACTED]");
    }
  }
  if (hasColonOrEq && (scrubbed.length <= 256 || KEY_VALUE_HINT_RE.test(scrubbed))) {
    scrubbed = scrubbed.replace(
      /\b(password|passwd|pwd|token|secret|api[-_]key|apikey|access[-_]key|private[-_]key|client[-_]secret|accessToken|clientSecret|privateKey|refreshToken|authToken|secretKey|accessKey|[A-Z0-9_-]+[-_](?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|`(?:[^`\\\r\n]|\\.)*`|["'`][^\s]*|[^\s"'`{}()[\],;][^\s"'`]*)/gi,
      (_m, name) => `${name}=[REDACTED]`,
    );
  }
  return scrubbed;
}

/** Normalizes backslashes to POSIX forward slashes. */
export const toPosixPath = (p) => String(p).replaceAll("\\", "/");

/** Returns true when `p` contains a colon outside a leading Windows drive prefix. */
export const hasNonDriveColon = (p) => String(p).replace(/^[A-Za-z]:(?:[\\/]|$)/, "").includes(":");

/** Formats and scrubs an error message, capped at 4000 characters. */
export const formatError = (error, secrets) => scrubSecrets(error instanceof Error ? error.message : String(error), secrets).slice(0, 4_000);

/** Computes Levenshtein edit distance between two strings. */
export function editDistance(a, b) {
  const l = String(a ?? ""), r = String(b ?? "");
  if (l === r) return 0;
  if (!l.length || !r.length) return l.length || r.length;
  let prev = Array.from({ length: r.length + 1 }, (_, i) => i);
  for (let i = 1, cur; i <= l.length; i += 1, prev = cur) {
    cur = [i];
    for (let j = 1; j <= r.length; j += 1) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (l[i - 1] === r[j - 1] ? 0 : 1)));
  }
  return prev[r.length];
}

/** Ranks candidate names closest to `target` using prefix, substring, and edit distance. */
export function suggestNames(target, candidates, max = 5) {
  const text = typeof target === "string" ? target : String(target ?? ""), lowered = text.toLowerCase();
  const scored = [...new Set((candidates ?? []).filter((c) => typeof c === "string" && c.length > 0))].map((candidate) => {
    const lc = candidate.toLowerCase();
    return { candidate, rank: lowered && lc.startsWith(lowered) ? 0 : lowered && lc.includes(lowered) ? 1 : 2, distance: editDistance(text, candidate) };
  });
  scored.sort((x, y) => x.rank - y.rank || x.distance - y.distance || x.candidate.localeCompare(y.candidate));
  return scored.slice(0, typeof max === "number" && Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 5).map((e) => e.candidate);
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

const UPPER_OR_NON_ASCII_RE = /[\u0041-\u005a\u0080-\uffff]/;

function nextPathSegment(text, length, from) {
  const isSlash = (c) => c === 47 || c === 92;
  let start = from;
  while (start < length && isSlash(text.charCodeAt(start))) start += 1;
  let end = start;
  while (end < length && !isSlash(text.charCodeAt(end))) end += 1;
  return [start, end];
}

function hasPathTraversalSegment(text, start, length) {
  for (let pos = start; pos < length; ) {
    const [s, e] = nextPathSegment(text, length, pos);
    if (e === s) break;
    if (e - s === 2 && text.charCodeAt(s) === 46 && text.charCodeAt(s + 1) === 46) return true;
    pos = e;
  }
  return false;
}

function segmentLowerEquals(text, start, end, expected) {
  if (end - start !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const c = text.charCodeAt(start + i);
    if (c > 127) return text.slice(start, end).toLowerCase() === expected;
    if ((c >= 65 && c <= 90 ? c + 32 : c) !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function forEachColonPart(lowerSegment, visit) {
  for (let partStart = 0; ; ) {
    let partEnd = lowerSegment.indexOf(":", partStart);
    if (partEnd === -1) partEnd = lowerSegment.length;
    if (partEnd > partStart) {
      let trimmedEnd = partEnd;
      while (trimmedEnd > partStart && (lowerSegment.charCodeAt(trimmedEnd - 1) === 46 || lowerSegment.charCodeAt(trimmedEnd - 1) === 32)) trimmedEnd -= 1;
      if (visit(partStart === 0 && trimmedEnd === lowerSegment.length ? lowerSegment : lowerSegment.slice(partStart, trimmedEnd))) return true;
    }
    if (partEnd === lowerSegment.length) return false;
    partStart = partEnd + 1;
  }
}

export function isSensitiveRelativePath(relativePath, options = {}) {
  const raw = typeof relativePath === "string" ? relativePath : String(relativePath ?? "");
  const length = raw.length;
  let scanStart = 0;
  if (options.allowDrivePrefix === true) {
    const drive = /^[\\/]?[A-Za-z]:[\\/]/.exec(raw);
    if (drive) scanStart = drive[0].length;
  }
  let pos = scanStart;
  let sawSegment = false;
  let traversal;
  let lastLowerSegment = "";
  while (true) {
    const [segmentStart, segmentEnd] = nextPathSegment(raw, length, pos);
    pos = segmentEnd;
    if (pos <= segmentStart) break;
    const segment = raw.slice(segmentStart, segmentEnd);
    const lowerSegment = UPPER_OR_NON_ASCII_RE.test(segment) ? segment.toLowerCase() : segment;
    lastLowerSegment = lowerSegment;
    sawSegment = true;
    if (options.blockColonSegments === true && lowerSegment.includes(":")) return true;
    if (forEachColonPart(lowerSegment, (s) => {
      let skip = false;
      if (s === ".gemini") {
        if (traversal === undefined) traversal = hasPathTraversalSegment(raw, scanStart, length);
        if (!traversal) {
          const [firstStart, firstEnd] = nextPathSegment(raw, length, segmentEnd);
          const [secondStart, secondEnd] = nextPathSegment(raw, length, firstEnd);
          skip = firstEnd > firstStart && secondEnd > secondStart &&
            segmentLowerEquals(raw, firstStart, firstEnd, "config") && segmentLowerEquals(raw, secondStart, secondEnd, "skills");
        }
      }
      return !skip && (
        SENSITIVE_DIRECTORIES.has(s) || (options.blockGitDir && s === ".git") ||
        ((s === ".env" || s.startsWith(".env.")) && !ENV_TEMPLATE_BASENAMES.has(s)) ||
        (s.startsWith("id_") && /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(s))
      );
    })) return true;
  }
  if (sawSegment && forEachColonPart(lastLowerSegment, (base) => {
    const dot = base.lastIndexOf(".");
    return SENSITIVE_BASENAMES.has(base) ||
      (base.startsWith("terraform.tfstate") && (base.length === 17 || base.charCodeAt(17) === 46)) ||
      ((base.startsWith("service") || base.startsWith("token")) && /^(?:service[-_]?account|token).+\.json$/i.test(base)) ||
      base === "token.json" ||
      (dot >= 0 && SENSITIVE_EXTENSIONS.has(base.slice(dot)));
  })) return true;
  return false;
}

function globSegmentRegExp(segment, checkRelativePath) {
  const star = checkRelativePath ? "[^/]*" : ".*", single = checkRelativePath ? "[^/]" : ".";
  const buildPattern = (allowCharacterClasses) => {
    let pattern = "";
    for (let i = 0; i < segment.length; i += 1) {
      const ch = segment[i];
      if (ch === "*") pattern += star;
      else if (ch === "?") pattern += single;
      else if (ch === "[" && allowCharacterClasses && segment.indexOf("]", i + 1) > i + 1) {
        const end = segment.indexOf("]", i + 1);
        let body = segment.slice(i + 1, end);
        if (body.startsWith("!") || body.startsWith("^")) body = `^${body.slice(1)}`;
        pattern += `[${body.replaceAll("\\", "\\\\")}]`;
        i = end;
      } else pattern += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return pattern;
  };
  try {
    return new RegExp(`^${buildPattern(true)}$`, "i");
  } catch {
    return new RegExp(`^${buildPattern(false)}$`, "i");
  }
}

/**
 * Returns true when a glob token has a segment matching any sensitive target.
 * @param {string} raw
 * @param {{ targets: readonly string[]; skipDoubleStar?: boolean; checkRelativePath?: boolean }} options
 */
export function matchesSensitiveGlobToken(raw, { targets, skipDoubleStar = false, checkRelativePath = false }) {
  if (!/[*?[\]]/.test(raw)) return false;
  const lowerTargets = targets.map((target) => target.toLowerCase());
  for (const segment of raw.replaceAll("\\", "/").split("/")) {
    if (!segment || (skipDoubleStar && segment === "**")) continue;
    if (/[*?[\]]/.test(segment)) {
      const re = globSegmentRegExp(segment, checkRelativePath);
      if (targets.some((target) => re.test(target))) return true;
    } else if (lowerTargets.includes(segment.toLowerCase()) || (checkRelativePath && isSensitiveRelativePath(segment, { blockGitDir: true }))) return true;
  }
  return false;
}

const RESOURCE_RELATIVE_OPTIONS = Object.freeze({ blockGitDir: true, allowDrivePrefix: true });
const EXTERNAL_SENSITIVE_OPTIONS = Object.freeze({ allowDrivePrefix: true, blockGitDir: true, blockColonSegments: true });

function inspectSensitiveResource(resource) {
  let value = String(resource ?? "").trim();
  if (!value) return { blocked: false, relative: undefined };
  const isHttp = /^https?:/i.test(value);
  if (isHttp || /^file:/i.test(value)) {
    if (isHttp) {
      value = value.replace(/^(https?:)[\\/]*/i, "$1//");
      const portVarMatch = SHELL_PORT_VAR_URL_RE.exec(value);
      const portVarName = portVarMatch ? (portVarMatch[2] ?? portVarMatch[3] ?? portVarMatch[4] ?? "") : "";
      if (portVarMatch && portVarName && !isSensitiveQueryName(portVarName)) value = `${portVarMatch[1]}:0${value.slice(portVarMatch[0].length)}`;
    }
    try {
      const url = new URL(value);
      if (url.username || url.password || [...url.searchParams.keys()].some(isSensitiveQueryName)) return { blocked: true, relative: undefined };
      if (isHttp) {
        try { value = decodeURIComponent(url.pathname); } catch { value = url.pathname; }
      } else {
        value = decodeURIComponent(url.pathname);
      }
    } catch {
      return { blocked: true, relative: undefined };
    }
  }
  const norm = path.posix.normalize(value.replaceAll("\\", "/").toLowerCase());
  if (norm === "/etc/shadow" || norm === "/etc/passwd" || norm.includes("/appdata/local/microsoft/credentials") || norm.includes("/appdata/roaming/microsoft/credentials") || /\/proc\/[^/]+\/environ$/.test(norm)) return { blocked: true, relative: undefined };
  return { blocked: false, relative: norm };
}

export function isSensitiveResource(resource) {
  const { blocked, relative } = inspectSensitiveResource(resource);
  return blocked || (relative !== undefined && isSensitiveRelativePath(relative, RESOURCE_RELATIVE_OPTIONS));
}

/** Returns true when an absolute external path matches sensitive path or resource rules. */
export function isSensitiveExternalPath(absolute) {
  return isSensitiveRelativePath(absolute, EXTERNAL_SENSITIVE_OPTIONS) || inspectSensitiveResource(absolute).blocked;
}
