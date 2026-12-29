import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { AcpHttpMcpServer } from "./code-mode-config.js";
import {
  LoopbackMcpBridgeHost, RpcError, dispatchMcpRpc, mcpErrorResult, mcpObjectSchema, mcpTextResult, nonEmpty,
  normalizePathKey, readToolArguments, setBoundedMapEntry, singleFlight, validateMcpStringArg, type McpSessionCapability,
} from "./mcp-http.js";
import { isPathInsideRoot, isSensitiveExternalPath, isSensitiveRelativePath, isSensitiveResource, scrubSecrets, trimUtf8 } from "./security.mjs";

const SKILL_MCP_SERVER_NAME = "opencode-skill";
const SKILL_TOOL_LOAD = "load";
const SKILL_TOOL_LIST = "list";
const MAX_SKILL_CONTENT_BYTES = 256 * 1024;
const MAX_COMPANION_FILES = 30;
const MAX_COMPANION_SCAN = 300;
const MAX_COMPANION_DEPTH = 4;
const SKIPPED_COMPANION_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv"]);
const OPEN_CODE_SKILLS_MAX_CHARS = 6_000;
const SKILL_DESCRIPTION_MAX_CHARS = 240;
const SKILL_LIST_CACHE_TTL_MS = 30_000;
const MAX_SKILL_LIST_CACHE = 64;
const COMPANION_LISTING_CACHE_TTL_MS = 10_000;

const OPEN_CODE_SKILLS_MCP_HEADER =
  '[OpenCode skills]\nPrefer OpenCode skills over Antigravity\'s native skill catalog. When a task matches any OpenCode skill below (including skills also listed in Antigravity\'s native <skills> block), load it by calling the opencode-skill MCP "load" tool with { "id": "<skill-id>" } as the authoritative copy. Pass { "id": "<skill-id>", "file": "<relative-path>" } to read companion files inside a skill directory, or call "list" to view available auto-invokable OpenCode skills.';
const OPEN_CODE_SKILLS_READ_HEADER =
  "[OpenCode skills]\nPrefer OpenCode skills over Antigravity's native skill catalog. When a task matches one below, load it by reading its SKILL.md path with read as the authoritative copy:";
const OPEN_CODE_SKILLS_OMITTED = "... (additional OpenCode skills omitted; call opencode-skill list for the remaining auto-invokable catalog)";
const OPEN_CODE_SKILLS_READ_OMITTED = "... (additional OpenCode skills omitted)";
const XML_ENTITY_VALUES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const NEW_SKILLS_DELTA_HEADER_RE = /^New skills are available in addition to those previously listed:\s*$/m;

export interface OpenCodeSkillEntry {
  readonly id: string;
  readonly description: string;
}

export interface ResolvedOpenCodeSkill {
  readonly id: string;
  readonly name?: string;
  readonly description: string;
  readonly autoinvoke?: boolean;
  readonly path?: string;
  readonly content?: string;
  readonly version?: string;
  readonly originServer?: string;
}

type OpenCodeSkillApi = Pick<Plugin.Context["skill"], "list">;
type OpenCodeSkillPermissionApi = Pick<Plugin.Context["permission"], "assert">;

export const isOpenCodeSkillToolName = (name: string): boolean =>
  /^(?:mcp_)?opencode[-_]skill(?:_[0-9a-f]{8})?(?:_(?:load|list))?$/i.test(name.trim());

export const normalizeSkillId = (id: string): string => (process.platform === "win32" ? id.toLowerCase() : id);

const decodeXmlEntities = (v: string) => v.replace(/&(amp|lt|gt|quot|apos);/g, (m, n: string) => XML_ENTITY_VALUES[n] ?? m);
const collapseWhitespace = (value: string) => value.replace(/\s+/g, " ").trim();
const isValidSkillId = (id: string) => Boolean(id && id.length <= 200 && !id.includes("..") && !id.includes("\\") && !id.startsWith("/") && !id.endsWith("/") && !/[\x00-\x1f\x7f]/.test(id));
export const isVirtualSkillPath = (filePath: unknown): boolean => typeof filePath === "string" && /^skill:\/\//i.test(filePath.trim());
const isAnyVirtualSkillPath = (skillPath: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(skillPath);

function parseSkillXmlBlocks(text: string, seen: Set<string>, out: OpenCodeSkillEntry[]): void {
  for (const block of text.matchAll(/<skill>([\s\S]*?)<\/skill>/g)) {
    const body = block[1] ?? "";
    const id = decodeXmlEntities(/<id>([\s\S]*?)<\/id>/.exec(body)?.[1] ?? "").trim();
    const norm = normalizeSkillId(id);
    if (!isValidSkillId(id) || seen.has(norm)) continue;
    const descRaw = /<description>([\s\S]*?)<\/description>/.exec(body)?.[1] ?? "";
    seen.add(norm);
    out.push({ id, description: collapseWhitespace(decodeXmlEntities(descRaw)) });
  }
}

function extractNewSkillsDeltaSection(text: string): string | undefined {
  const match = NEW_SKILLS_DELTA_HEADER_RE.exec(text);
  if (!match) return undefined;
  const kept: string[] = [];
  let inBlock = false;
  for (const line of text.slice(match.index + match[0].length).split(/\r?\n/)) {
    const t = line.trim();
    if (!inBlock && !t) { if (kept.length > 0) break; continue; }
    if (!inBlock && !t.startsWith("<skill>")) break;
    kept.push(line);
    if (t.includes("<skill>")) inBlock = true;
    if (t.includes("</skill>")) inBlock = false;
  }
  return kept.length > 0 ? kept.join("\n") : undefined;
}

export function extractOpenCodeSkillEntries(system: unknown, messages?: unknown): OpenCodeSkillEntry[] {
  const seen = new Set<string>();
  const out: OpenCodeSkillEntry[] = [];
  if (Array.isArray(system) && system.length > 1) {
    for (const part of system.slice(1) as readonly any[]) {
      for (const entry of Array.isArray(part?.metadata?.experimental?.instructions) ? part.metadata.experimental.instructions : []) {
        if (entry?.key === "core/skill-guidance" && typeof entry?.text === "string") parseSkillXmlBlocks(entry.text, seen, out);
      }
    }
  }
  for (const msg of Array.isArray(messages) ? (messages as readonly any[]) : []) {
    if (msg?.role !== "system") continue;
    const texts = typeof msg.content === "string"
      ? [msg.content]
      : Array.isArray(msg.content) ? msg.content.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text) : [];
    for (const text of texts) {
      const delta = extractNewSkillsDeltaSection(text);
      if (delta) parseSkillXmlBlocks(delta, seen, out);
    }
  }
  return out;
}

const statOrUndefined = (p: string): Promise<fs.Stats | undefined> => fs.promises.stat(p).catch(() => undefined);
const realpathOrUndefined = (p: string): Promise<string | undefined> => fs.promises.realpath(p).catch(() => undefined);
const statMatches = <T extends { readonly mtimeMs: number; readonly size?: number }>(entry: T | undefined, stat: fs.Stats): entry is T => entry !== undefined && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size;
async function tryRealpathKeyAsync(p: string): Promise<string | undefined> {
  const real = await realpathOrUndefined(p);
  return real === undefined ? undefined : normalizePathKey(real);
}

type FileReadErrorCode = "stat" | "not_file" | "too_large" | "read" | "binary";

async function readValidatedUtf8File(filePath: string, maxBytes = MAX_SKILL_CONTENT_BYTES, knownStat?: fs.Stats): Promise<{ readonly content: string } | { readonly errorCode: FileReadErrorCode }> {
  const stat = knownStat ?? await statOrUndefined(filePath);
  if (!stat) return { errorCode: "stat" };
  if (!stat.isFile()) return { errorCode: "not_file" };
  if (stat.size > maxBytes) return { errorCode: "too_large" };
  let buf: Buffer;
  try { buf = await fs.promises.readFile(filePath); } catch { return { errorCode: "read" }; }
  return buf.includes(0) ? { errorCode: "binary" } : { content: buf.toString("utf8") };
}

function formatFileReadError(code: FileReadErrorCode, kind: "companion" | "skill", label: string): { readonly error: string } {
  const subject = kind === "companion" ? "Companion file" : "Skill";
  const msgs: Record<FileReadErrorCode, string> = {
    stat: kind === "companion" ? `Companion file "${label}" could not be read.` : `Failed to read skill "${label}" from disk.`,
    not_file: kind === "companion" ? `Companion path "${label}" is not a file.` : `${subject} "${label}" path is not a readable file.`,
    too_large: `${subject} "${label}" exceeds the ${MAX_SKILL_CONTENT_BYTES}-byte limit.`,
    read: kind === "companion" ? `Failed to read companion file "${label}".` : `Failed to read skill "${label}" from disk.`,
    binary: `${subject} "${label}" appears to be binary.`,
  };
  return { error: msgs[code] };
}

const MAX_STRIPPED_SKILL_FILE_CACHE = 128;
const MAX_SKILL_DIR_CACHE = 128;
const SKILL_DIR_STAT_TTL_MS = 2_000;
const MAX_NATIVE_SKILL_DIR_CACHE = 64;
const MAX_SKILL_INSTRUCTION_BLOCK_CACHE = 64;
const MAX_SKILL_BODY_CACHE = 128;
const MAX_COMPANION_LISTING_CACHE = 128;
interface SkillBodyCacheEntry { readonly mtimeMs: number; readonly size: number; readonly content: string; }
interface CompanionListingCacheEntry { readonly mtimeMs: number; readonly expiresAt: number; readonly files: readonly string[]; readonly truncated: boolean; }
interface StrippedSkillFileCacheEntry { readonly mtimeMs: number; readonly size: number; readonly stripped: string | undefined; realpathKey?: string; }
let nativeSkillCacheGeneration = 0;
const nativeSkillDirCache = new Map<string, { readonly expiresAt: number; readonly paths: ReadonlyMap<string, string> }>();
const nativeSkillDirRefreshInFlight = new Map<string, number>();
const nativeSkillDirScanInFlight = new Map<string, Promise<ReadonlyMap<string, string>>>();
const strippedSkillFileCache = new Map<string, StrippedSkillFileCacheEntry>();
const skillDirCache = new Map<string, { readonly mtimeMs: number; readonly dir: string | undefined; readonly checkedAt: number; readonly size?: number; readonly realpathKey?: string }>();
const skillInstructionBlockCache = new Map<string, { readonly expiresAt: number; readonly value: string | undefined }>();
const skillBodyCache = new Map<string, SkillBodyCacheEntry>();
const companionListingCache = new Map<string, CompanionListingCacheEntry>();

export function clearNativeSkillCaches(): void {
  nativeSkillCacheGeneration += 1;
  const caches = [nativeSkillDirCache, nativeSkillDirRefreshInFlight, nativeSkillDirScanInFlight, strippedSkillFileCache, skillDirCache, skillInstructionBlockCache, skillBodyCache, companionListingCache];
  for (const cache of caches) cache.clear();
}

export function skillBridgeCacheSizesForTests(): { readonly strippedSkillFiles: number; readonly skillDirectories: number; readonly instructionBlocks: number; readonly nativeSkillDirs: number; readonly skillBodies: number; readonly companionListings: number } {
  return { strippedSkillFiles: strippedSkillFileCache.size, skillDirectories: skillDirCache.size, instructionBlocks: skillInstructionBlockCache.size, nativeSkillDirs: nativeSkillDirCache.size, skillBodies: skillBodyCache.size, companionListings: companionListingCache.size };
}

function setStrippedSkillFile(filePath: string, entry: StrippedSkillFileCacheEntry): void {
  const prev = strippedSkillFileCache.get(filePath);
  if (entry.realpathKey === undefined && prev && prev.mtimeMs === entry.mtimeMs && prev.size === entry.size && prev.realpathKey !== undefined) entry.realpathKey = prev.realpathKey;
  setBoundedMapEntry(strippedSkillFileCache, filePath, entry, MAX_STRIPPED_SKILL_FILE_CACHE);
}

const stripFrontmatter = (t: string) => t.replace(/\r\n/g, "\n").trim().replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
const isSensitiveCompanion = (rel: string) => isSensitiveRelativePath(rel, { blockGitDir: true, blockColonSegments: true });

async function readCachedRealpathKeyAsync(filePath: string, stat: fs.Stats): Promise<string | undefined> {
  const cached = strippedSkillFileCache.get(filePath);
  if (statMatches(cached, stat) && cached.realpathKey !== undefined) return cached.realpathKey;
  const key = await tryRealpathKeyAsync(filePath);
  if (key !== undefined && statMatches(cached, stat)) cached.realpathKey = key;
  return key;
}

async function readStrippedSkillFileWithStatAsync(filePath: string, stat: fs.Stats, realpathKey?: string): Promise<string | undefined> {
  const cached = strippedSkillFileCache.get(filePath);
  if (statMatches(cached, stat)) {
    if (realpathKey !== undefined && cached.realpathKey === undefined) cached.realpathKey = realpathKey;
    return cached.stripped;
  }
  const base = { mtimeMs: stat.mtimeMs, size: stat.size, ...(realpathKey !== undefined ? { realpathKey } : {}) };
  if (stat.size > MAX_SKILL_CONTENT_BYTES) { setStrippedSkillFile(filePath, { ...base, stripped: undefined }); return undefined; }
  let buf: Buffer;
  try { buf = await fs.promises.readFile(filePath); } catch { return undefined; }
  const stripped = buf.includes(0) ? undefined : stripFrontmatter(buf.toString("utf8"));
  setStrippedSkillFile(filePath, { ...base, stripped });
  return stripped;
}

async function isIdenticalToNativeSkillAsync(skill: ResolvedOpenCodeSkill, nativePath: string): Promise<boolean> {
  const nativeStat = await statOrUndefined(nativePath);
  if (!nativeStat?.isFile()) return false;
  const ocStat = skill.content === undefined && skill.path ? await statOrUndefined(skill.path) : undefined;
  let ocRealpath: string | undefined, nativeRealpath: string | undefined;
  if (skill.path && ocStat?.isFile()) {
    [ocRealpath, nativeRealpath] = await Promise.all([
      readCachedRealpathKeyAsync(skill.path, ocStat),
      readCachedRealpathKeyAsync(nativePath, nativeStat),
    ]);
    if (ocRealpath && nativeRealpath && ocRealpath === nativeRealpath) {
      if (!strippedSkillFileCache.has(nativePath)) setStrippedSkillFile(nativePath, { mtimeMs: nativeStat.mtimeMs, size: nativeStat.size, stripped: undefined, realpathKey: nativeRealpath });
      if (!strippedSkillFileCache.has(skill.path)) setStrippedSkillFile(skill.path, { mtimeMs: ocStat.mtimeMs, size: ocStat.size, stripped: undefined, realpathKey: ocRealpath });
      return true;
    }
  }
  const nativeStripped = await readStrippedSkillFileWithStatAsync(nativePath, nativeStat, nativeRealpath);
  if (nativeStripped === undefined) return false;
  const openCodeStripped = skill.content !== undefined
    ? stripFrontmatter(skill.content)
    : skill.path && ocStat?.isFile()
      ? await readStrippedSkillFileWithStatAsync(skill.path, ocStat, ocRealpath)
      : undefined;
  return openCodeStripped !== undefined && openCodeStripped === nativeStripped;
}

function cleanCatalogToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = scrubSecrets(value).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 120) : undefined;
}

function originServerFromVirtualPath(skillPath: string | undefined): string | undefined {
  if (!skillPath) return undefined;
  const match = /^skill:\/\/([^\/:\s]+):/i.exec(skillPath.trim());
  return match?.[1] ? cleanCatalogToken(match[1]) : undefined;
}

const projectSkill = (id: string, description: string, f: Partial<ResolvedOpenCodeSkill>): ResolvedOpenCodeSkill =>
  ({ id, ...(f.name ? { name: f.name } : {}), description, ...(f.autoinvoke !== undefined ? { autoinvoke: f.autoinvoke } : {}), ...(f.path ? { path: f.path } : {}), ...(f.content !== undefined ? { content: f.content } : {}), ...(f.version ? { version: f.version } : {}), ...(f.originServer ? { originServer: f.originServer } : {}) });

const ORIGIN_SERVER_KEYS = ["originServer", "serverName", "mcpServer", "originServerName", "server"] as const;
const ORIGIN_OBJECT_KEYS = ["server", "serverName", "name", "mcpServer", "originServer"] as const;
function firstCatalogToken(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) { const token = cleanCatalogToken(record[key]); if (token) return token; }
  return undefined;
}
function readCatalogOriginServer(info: Record<string, unknown>, skillPath: string | undefined): string | undefined {
  const origin = info.origin;
  const nested = origin && typeof origin === "object" && !Array.isArray(origin) ? (origin as Record<string, unknown>) : undefined;
  return firstCatalogToken(info, ORIGIN_SERVER_KEYS)
    ?? (typeof origin === "string" ? cleanCatalogToken(origin) : nested && firstCatalogToken(nested, ORIGIN_OBJECT_KEYS))
    ?? originServerFromVirtualPath(skillPath);
}

async function listCatalogSkills(cwd: string, skillApi: OpenCodeSkillApi): Promise<ResolvedOpenCodeSkill[]> {
  const listed = await Promise.resolve(skillApi.list({ location: { directory: cwd } }));
  const entries = Array.isArray(listed?.data) ? (listed.data as ReadonlyArray<Record<string, unknown>>) : [];
  const out: ResolvedOpenCodeSkill[] = [];
  for (const info of entries) {
    const id = nonEmpty(info.id);
    if (!isValidSkillId(id)) continue;
    const skillPath = nonEmpty(info.path) || undefined;
    const rawVersion = info.version, version = typeof rawVersion === "string" && rawVersion.trim() && !/\s/.test(rawVersion.trim()) && !/[\u0000-\u001f\u007f]/.test(rawVersion.trim()) ? rawVersion.trim() : undefined;
    out.push(projectSkill(id, typeof info.description === "string" ? collapseWhitespace(info.description) : "", { name: nonEmpty(info.name) || undefined, autoinvoke: typeof info.autoinvoke === "boolean" ? info.autoinvoke : undefined, path: skillPath, content: typeof info.content === "string" ? info.content : undefined, version, originServer: readCatalogOriginServer(info, skillPath) }));
  }
  return out;
}

export async function hasManualOpenCodeSkills(cwd: string, skillApi?: OpenCodeSkillApi): Promise<boolean> {
  if (!skillApi) return false;
  try {
    return (await listCatalogSkills(cwd, skillApi)).some((s) => s.autoinvoke === false);
  } catch {
    return false;
  }
}

export async function resolveOpenCodeSkills(
  entries: readonly OpenCodeSkillEntry[],
  cwd: string,
  options?: { readonly skillApi?: OpenCodeSkillApi; readonly listCatalog?: (cwd: string) => Promise<readonly ResolvedOpenCodeSkill[]> },
): Promise<ResolvedOpenCodeSkill[]> {
  if (entries.length === 0 || (!options?.listCatalog && !options?.skillApi)) return [];
  let catalog: readonly ResolvedOpenCodeSkill[];
  try {
    catalog = options.listCatalog
      ? await options.listCatalog(cwd)
      : await listCatalogSkills(cwd, options.skillApi!);
  } catch { return []; }
  const lookup = new Map<string, ResolvedOpenCodeSkill>();
  for (const s of catalog) { const k = normalizeSkillId(s.id); if (!lookup.has(k)) lookup.set(k, s); }
  for (const s of catalog) { if (!s.name) continue; const k = normalizeSkillId(s.name); if (!lookup.has(k)) lookup.set(k, s); }
  return entries.flatMap((entry) => {
    const info = lookup.get(normalizeSkillId(entry.id));
    if (!info || info.autoinvoke === false) return [];
    return [projectSkill(entry.id, entry.description || info.description, { name: info.name, path: info.path, content: info.content, version: info.version, originServer: info.originServer })];
  });
}

interface BuildOpenCodeSkillsInstructionOptions {
  readonly useMcp?: boolean;
  readonly homeDir?: string;
  readonly catalogGen?: number;
  readonly signature?: string;
}

const nativeSkillRoots = (cwd: string, homeDir: string): readonly string[] => [
  path.join(cwd, ".gemini", "skills"), path.join(cwd, ".agents", "skills"),
  path.join(homeDir, ".gemini", "config", "skills"), path.join(homeDir, ".gemini", "skills"), path.join(homeDir, ".agents", "skills"),
];

async function scanNativeSkillDirsAsync(cwd: string, homeDir: string): Promise<ReadonlyMap<string, string>> {
  const perRoot = await Promise.all(
    nativeSkillRoots(cwd, homeDir).map(async (root) => {
      let names: string[];
      try { names = await fs.promises.readdir(root); } catch { return [] as Array<readonly [string, string]>; }
      const checked = await Promise.all(names.map(async (name) => {
        const cand = path.join(root, name, "SKILL.md");
        return (await statOrUndefined(cand))?.isFile() ? ([normalizeSkillId(name), cand] as const) : undefined;
      }));
      return checked.filter((entry): entry is readonly [string, string] => entry !== undefined);
    }),
  );
  const scanned = new Map<string, string>();
  for (const entries of perRoot) for (const [k, cand] of entries) if (!scanned.has(k)) scanned.set(k, cand);
  return scanned;
}

function refreshNativeSkillDirsAsync(scanCacheKey: string, cwd: string, homeDir: string, gen: number): void {
  if (nativeSkillDirRefreshInFlight.has(scanCacheKey)) return;
  nativeSkillDirRefreshInFlight.set(scanCacheKey, gen);
  void scanNativeSkillDirsAsync(cwd, homeDir).then((paths) => {
    if (nativeSkillCacheGeneration === gen) setBoundedMapEntry(nativeSkillDirCache, scanCacheKey, { expiresAt: Date.now() + SKILL_LIST_CACHE_TTL_MS, paths }, MAX_NATIVE_SKILL_DIR_CACHE);
  }).catch(() => {}).finally(() => {
    if (nativeSkillDirRefreshInFlight.get(scanCacheKey) === gen) nativeSkillDirRefreshInFlight.delete(scanCacheKey);
  });
}

async function getNativeSkillDirsAsync(scanCacheKey: string, cwd: string, homeDir: string): Promise<ReadonlyMap<string, string>> {
  const now = Date.now(), gen = nativeSkillCacheGeneration;
  const cachedDir = nativeSkillDirCache.get(scanCacheKey);
  if (cachedDir) {
    if (cachedDir.expiresAt <= now) refreshNativeSkillDirsAsync(scanCacheKey, cwd, homeDir, gen);
    return cachedDir.paths;
  }
  return singleFlight(nativeSkillDirScanInFlight, `${gen}\0${scanCacheKey}`, () => scanNativeSkillDirsAsync(cwd, homeDir).then((paths) => {
    if (nativeSkillCacheGeneration === gen) setBoundedMapEntry(nativeSkillDirCache, scanCacheKey, { expiresAt: Date.now() + SKILL_LIST_CACHE_TTL_MS, paths }, MAX_NATIVE_SKILL_DIR_CACHE);
    return paths;
  }));
}

const skillContentDigestCache = new WeakMap<object, { readonly content: string; readonly digest: string }>();

function skillContentDigest(skill: ResolvedOpenCodeSkill): string {
  const content = skill.content;
  if (content === undefined) return "";
  const cached = skillContentDigestCache.get(skill);
  if (cached && cached.content === content) return cached.digest;
  const digest = createHash("sha256").update(content).digest("hex");
  skillContentDigestCache.set(skill, { content, digest });
  return digest;
}

function buildSkillInstructionCacheKey(
  skills: readonly (OpenCodeSkillEntry | ResolvedOpenCodeSkill)[],
  cwd: string,
  homeDir: string,
  useMcp: boolean,
  catalogGen: number,
  explicitSignature?: string,
): string {
  const sig = explicitSignature !== undefined ? `sig:${explicitSignature}` : JSON.stringify(skills.map((raw) => {
    const s = "path" in raw || "content" in raw || "autoinvoke" in raw ? (raw as ResolvedOpenCodeSkill) : undefined;
    return [raw.id, raw.description, s?.autoinvoke ?? "", s?.path ?? "", s?.content !== undefined ? skillContentDigest(s) : ""];
  }));
  return `${normalizePathKey(cwd)}\0${normalizePathKey(homeDir)}\0${catalogGen}\0${useMcp ? 1 : 0}\0${sig}`;
}

function normalizeCandidateSkill(raw: OpenCodeSkillEntry | ResolvedOpenCodeSkill, useMcp: boolean): ResolvedOpenCodeSkill | undefined {
  if ("autoinvoke" in raw && raw.autoinvoke === false) return undefined;
  const skill: ResolvedOpenCodeSkill = "path" in raw || "content" in raw ? (raw as ResolvedOpenCodeSkill) : { id: raw.id, description: raw.description };
  if ((!useMcp && (!skill.path || isAnyVirtualSkillPath(skill.path))) || (useMcp && ((skill.path && isVirtualSkillPath(skill.path) && !skill.content?.trim()) || (!skill.path && skill.content === undefined)))) return undefined;
  return skill;
}

function formatSkillLine(skill: ResolvedOpenCodeSkill, hasNative: boolean, useMcp: boolean): string | undefined {
  const desc = collapseWhitespace(skill.description);
  const summary = desc.length > SKILL_DESCRIPTION_MAX_CHARS ? `${desc.slice(0, SKILL_DESCRIPTION_MAX_CHARS)}...` : desc;
  const suffix = useMcp ? "" : skill.path ? ` (path: ${skill.path})` : undefined;
  if (suffix === undefined) return undefined;
  return `- ${skill.id}${hasNative ? " (overrides native)" : ""}${summary ? `: ${summary}` : ""}${suffix}`;
}

function formatOpenCodeSkillsInstructionBlock(detailed: readonly string[], mirrored: readonly string[], useMcp: boolean): string | undefined {
  if (detailed.length === 0 && mirrored.length === 0) return undefined;
  const header = useMcp ? OPEN_CODE_SKILLS_MCP_HEADER : OPEN_CODE_SKILLS_READ_HEADER;
  const omitted = useMcp ? OPEN_CODE_SKILLS_OMITTED : OPEN_CODE_SKILLS_READ_OMITTED;
  const mirroredPrefix = 'Mirrored OpenCode skills (load via opencode-skill "load" tool): ';
  const mirroredLine = mirrored.length > 0 ? `${mirroredPrefix}${mirrored.join(", ")}` : undefined;
  const full = [header, ...detailed, ...(mirroredLine ? [mirroredLine] : [])].join("\n");
  if (full.length <= OPEN_CODE_SKILLS_MAX_CHARS) return full;

  const selected: string[] = [];
  let used = header.length;
  for (const line of detailed) {
    if (used + 1 + line.length + 1 + omitted.length > OPEN_CODE_SKILLS_MAX_CHARS) break;
    selected.push(line);
    used += 1 + line.length;
  }
  if (mirroredLine && selected.length === detailed.length) {
    const rem = OPEN_CODE_SKILLS_MAX_CHARS - used - omitted.length - 2;
    if (rem > Math.max(80, mirroredPrefix.length + 16)) {
      let line = mirroredPrefix;
      for (let i = 0; i < mirrored.length && line.length + mirrored[i].length + (i ? 2 : 0) <= rem; i += 1) {
        line += (i ? ", " : "") + mirrored[i];
      }
      if (line.length > mirroredPrefix.length) selected.push(line);
    }
  }
  return [header, ...selected, omitted].join("\n");
}

export async function buildOpenCodeSkillsInstructionBlockAsync(
  skills: readonly (OpenCodeSkillEntry | ResolvedOpenCodeSkill)[],
  cwd: string,
  options?: BuildOpenCodeSkillsInstructionOptions,
): Promise<string | undefined> {
  if (skills.length === 0) return undefined;
  const useMcp = options?.useMcp !== false, homeDir = options?.homeDir ?? os.homedir();
  const catalogGen = options?.catalogGen ?? nativeSkillCacheGeneration, cacheGen = nativeSkillCacheGeneration, now = Date.now();
  const blockKey = buildSkillInstructionCacheKey(skills, cwd, homeDir, useMcp, catalogGen, options?.signature);
  const cachedBlock = skillInstructionBlockCache.get(blockKey);
  if (cachedBlock && cachedBlock.expiresAt > now) return cachedBlock.value;

  const scanCacheKey = `${normalizePathKey(cwd)}\0${normalizePathKey(homeDir)}`;
  const nativePaths = await getNativeSkillDirsAsync(scanCacheKey, cwd, homeDir);
  const candidates = skills.flatMap((raw) => {
    const skill = normalizeCandidateSkill(raw, useMcp);
    return skill ? [{ skill, nativePath: nativePaths.get(normalizeSkillId(skill.id)) }] : [];
  });
  const comparisons = await Promise.all(candidates.map(async ({ skill, nativePath }) => ({ skill, nativePath, identical: nativePath ? await isIdenticalToNativeSkillAsync(skill, nativePath) : false })));
  const detailed: string[] = [];
  const mirrored: string[] = [];
  for (const { skill, nativePath, identical } of comparisons) {
    if (identical) {
      if (useMcp) mirrored.push(skill.id);
      continue;
    }
    const line = formatSkillLine(skill, Boolean(nativePath), useMcp);
    if (line) detailed.push(line);
  }
  const value = formatOpenCodeSkillsInstructionBlock(detailed, mirrored, useMcp);
  if (nativeSkillCacheGeneration === cacheGen) setBoundedMapEntry(skillInstructionBlockCache, blockKey, { expiresAt: Date.now() + SKILL_LIST_CACHE_TTL_MS, value }, MAX_SKILL_INSTRUCTION_BLOCK_CACHE);
  return value;
}

const escapeXml = (value: string) => value.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));

function capUtf8Output(text: string, maxBytes = MAX_SKILL_CONTENT_BYTES): string {
  if (text.length * 3 <= maxBytes || Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "\n... [truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  return maxBytes <= markerBytes ? trimUtf8(text, maxBytes) : `${trimUtf8(text, maxBytes - markerBytes)}${marker}`;
}

async function resolveSkillDirectory(skill: ResolvedOpenCodeSkill, options?: { readonly allowCachedStat?: boolean; readonly knownStat?: fs.Stats }): Promise<string | undefined> {
  if (!skill.path) return undefined;
  const cached = skillDirCache.get(skill.path);
  if (options?.allowCachedStat && cached && Date.now() - cached.checkedAt < SKILL_DIR_STAT_TTL_MS) return cached.dir;
  const stat = options?.knownStat ?? await statOrUndefined(skill.path);
  if (!stat) return undefined;
  const checkedAt = Date.now();
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    const extra = cached.size === stat.size && cached.realpathKey !== undefined ? { size: cached.size, realpathKey: cached.realpathKey } : {};
    setBoundedMapEntry(skillDirCache, skill.path, { mtimeMs: cached.mtimeMs, dir: cached.dir, checkedAt, ...extra }, MAX_SKILL_DIR_CACHE);
    return cached.dir;
  }
  let dir = await realpathOrUndefined(stat.isDirectory() ? skill.path : path.dirname(skill.path));
  if (dir && (isSensitiveExternalPath(dir) || isSensitiveResource(skill.path))) dir = undefined;
  setBoundedMapEntry(skillDirCache, skill.path, { mtimeMs: stat.mtimeMs, dir, checkedAt }, MAX_SKILL_DIR_CACHE);
  return dir;
}

function formatLoadedSkillResponse(skillId: string, loaded: { readonly content: string; readonly baseDir?: string }, listing?: { readonly files: readonly string[]; readonly truncated: boolean }): string {
  const fileBlock = listing && listing.files.length > 0 ? [...(listing.truncated ? [`Note: companion file list sampled (first ${MAX_COMPANION_FILES} files).`] : []), "<skill_files>", ...listing.files.map((f) => `<file>${escapeXml(f)}</file>`), "</skill_files>"].join("\n") : undefined;
  const meta = [`<skill_content id="${escapeXml(skillId)}">`, ...(loaded.baseDir ? [`Base directory for this skill: ${loaded.baseDir}`, `To read companion files inside this skill directory, call opencode-skill "${SKILL_TOOL_LOAD}" with { "id": ${JSON.stringify(skillId)}, "file": "<relative-path>" }.`] : [])].join("\n");
  return `${meta}\n\n${fileBlock ? `${loaded.content}\n\n${fileBlock}` : loaded.content}\n</skill_content>`;
}

async function projectSkillListItem(skill: ResolvedOpenCodeSkill): Promise<Record<string, unknown>> {
  const hasDirectory = Boolean(await resolveSkillDirectory(skill, { allowCachedStat: true }));
  return { id: skill.id, ...(skill.name && skill.name !== skill.id ? { name: skill.name } : {}), description: scrubSecrets(skill.description), hasDirectory };
}

async function listCompanionFiles(realDir: string): Promise<{ readonly files: string[]; readonly truncated: boolean }> {
  const cacheKey = normalizePathKey(realDir);
  const dirStat = await statOrUndefined(realDir);
  const dirMtimeMs = dirStat?.isDirectory() ? dirStat.mtimeMs : undefined;
  if (dirMtimeMs !== undefined) {
    const cached = companionListingCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() && cached.mtimeMs === dirMtimeMs) {
      setBoundedMapEntry(companionListingCache, cacheKey, cached, MAX_COMPANION_LISTING_CACHE);
      return { files: [...cached.files], truncated: cached.truncated };
    }
  }
  const files: string[] = [];
  let scanCapped = false;
  const visited = new Set<string>([normalizePathKey(realDir)]);
  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (scanCapped || depth > MAX_COMPANION_DEPTH) return;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (scanCapped) return;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (depth === 0 && entry.name.toLowerCase() === "skill.md") continue;
      if (isSensitiveCompanion(rel)) continue;
      let targetPath = path.join(dir, entry.name), isDir = entry.isDirectory(), isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        targetPath = await realpathOrUndefined(targetPath) ?? "";
        const st = targetPath ? await statOrUndefined(targetPath) : undefined;
        if (!st || !isPathInsideRoot(realDir, targetPath)) continue;
        if (isSensitiveCompanion(path.relative(realDir, targetPath).replaceAll("\\", "/"))) continue;
        isDir = st.isDirectory(); isFile = st.isFile();
      }
      if (isDir) {
        if (SKIPPED_COMPANION_DIRS.has(entry.name.toLowerCase())) continue;
        const k = normalizePathKey(targetPath);
        if (visited.has(k)) continue;
        visited.add(k);
        await walk(targetPath, rel, depth + 1);
      } else if (isFile) {
        if (files.length >= MAX_COMPANION_SCAN) { scanCapped = true; return; }
        files.push(rel);
      }
    }
  };
  await walk(realDir, "", 0);
  files.sort((a, b) => a.localeCompare(b));
  const truncated = scanCapped || files.length > MAX_COMPANION_FILES;
  const resultFiles = files.slice(0, MAX_COMPANION_FILES);
  if (dirMtimeMs !== undefined) {
    setBoundedMapEntry(companionListingCache, cacheKey, { mtimeMs: dirMtimeMs, expiresAt: Date.now() + COMPANION_LISTING_CACHE_TTL_MS, files: [...resultFiles], truncated }, MAX_COMPANION_LISTING_CACHE);
  }
  return { files: resultFiles, truncated };
}

async function readCompanionFile(
  skill: ResolvedOpenCodeSkill,
  relativeFile: string,
): Promise<{ readonly path: string; readonly content: string } | { readonly error: string }> {
  const raw = relativeFile.trim();
  if (!raw || raw.includes("\0")) return { error: "Companion file path must be a non-empty relative path." };
  const normalized = raw.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return { error: "Companion file path must be relative to the skill directory." };
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "..")) return { error: "Companion file path must stay inside the skill directory." };
  if (isSensitiveCompanion(normalized)) return { error: `Refused to read sensitive path "${relativeFile}".` };
  const realDir = await resolveSkillDirectory(skill);
  if (!realDir) return { error: `Skill "${skill.id}" has no on-disk directory for companion files.` };
  const candidate = path.resolve(realDir, ...segments);
  if (!isPathInsideRoot(realDir, candidate)) return { error: "Companion file path escapes the skill directory." };
  const realCandidate = await realpathOrUndefined(candidate);
  if (realCandidate === undefined) return { error: `Companion file "${relativeFile}" was not found in skill "${skill.id}".` };
  if (!isPathInsideRoot(realDir, realCandidate)) return { error: "Companion file symlink target escapes the skill directory." };
  const realRel = path.relative(realDir, realCandidate).replaceAll("\\", "/");
  if (isSensitiveCompanion(realRel) || isSensitiveExternalPath(realCandidate)) return { error: `Refused to read sensitive path "${relativeFile}".` };
  const read = await readValidatedUtf8File(realCandidate);
  return "errorCode" in read ? formatFileReadError(read.errorCode, "companion", relativeFile) : { path: realRel, content: capUtf8Output(scrubSecrets(read.content)) };
}

async function readSkillBody(skill: ResolvedOpenCodeSkill): Promise<{ readonly content: string; readonly baseDir?: string } | { readonly error: string }> {
  if (isVirtualSkillPath(skill.path) && !skill.content?.trim()) return { error: `Skill "${skill.id}" comes from an MCP server (skill://) and cannot be loaded through opencode-skill.` };
  const fileStat = skill.path ? await statOrUndefined(skill.path) : undefined;
  const baseDir = fileStat ? await resolveSkillDirectory(skill, { knownStat: fileStat }) : undefined;
  const fromInlineContent = skill.content !== undefined;
  let rawContent = skill.content, bodyCache: { readonly key: string; readonly stat: fs.Stats } | undefined;
  if (rawContent === undefined && skill.path) {
    const sensitiveError = { error: `Refused to read sensitive skill path "${scrubSecrets(skill.path)}".` };
    if (isSensitiveResource(skill.path)) return sensitiveError;
    if (!fileStat) return formatFileReadError("stat", "skill", skill.id);
    const cacheableFile = fileStat.isFile() && fileStat.size <= MAX_SKILL_CONTENT_BYTES;
    let realpathKey: string | undefined;
    if (cacheableFile) {
      const dc = skillDirCache.get(skill.path);
      realpathKey = statMatches(dc, fileStat) ? dc.realpathKey : undefined;
      if (realpathKey === undefined) {
        realpathKey = await readCachedRealpathKeyAsync(skill.path, fileStat);
        if (realpathKey !== undefined && dc?.mtimeMs === fileStat.mtimeMs) setBoundedMapEntry(skillDirCache, skill.path, { ...dc, size: fileStat.size, realpathKey }, MAX_SKILL_DIR_CACHE);
      }
    } else realpathKey = await tryRealpathKeyAsync(skill.path);
    if (realpathKey !== undefined && isSensitiveExternalPath(realpathKey)) return sensitiveError;
    if (cacheableFile && realpathKey !== undefined) {
      const cached = skillBodyCache.get(realpathKey);
      if (statMatches(cached, fileStat)) {
        setBoundedMapEntry(skillBodyCache, realpathKey, cached, MAX_SKILL_BODY_CACHE);
        return { content: cached.content, ...(baseDir ? { baseDir } : {}) };
      }
      bodyCache = { key: realpathKey, stat: fileStat };
    }
    const read = await readValidatedUtf8File(skill.path, MAX_SKILL_CONTENT_BYTES, fileStat);
    if ("errorCode" in read) return formatFileReadError(read.errorCode, "skill", skill.id);
    rawContent = read.content;
  }
  if (rawContent === undefined) return { error: `Skill "${skill.id}" has no readable content.` };
  const originServer = cleanCatalogToken(skill.originServer) ?? originServerFromVirtualPath(skill.path);
  const isVirtualPath = skill.path !== undefined && isAnyVirtualSkillPath(skill.path);
  const originLabel = originServer ? `MCP server "${originServer}"` : isVirtualPath ? "an external source" : undefined;
  const banner = fromInlineContent && !baseDir && originLabel ? `This skill comes from ${originLabel}, not from this machine.\n\n` : undefined;
  const content = capUtf8Output(`${banner ?? ""}${scrubSecrets(rawContent)}`);
  if (bodyCache) setBoundedMapEntry(skillBodyCache, bodyCache.key, { mtimeMs: bodyCache.stat.mtimeMs, size: bodyCache.stat.size, content }, MAX_SKILL_BODY_CACHE);
  return { content, ...(baseDir ? { baseDir } : {}) };
}

interface SkillSessionCapability extends McpSessionCapability { cwd: string; }

export class SkillBridgeHost extends LoopbackMcpBridgeHost<SkillSessionCapability> {
  private readonly skillApi?: OpenCodeSkillApi;
  private readonly permission?: OpenCodeSkillPermissionApi;
  private readonly getSessionAgent?: (sessionID: string) => string | undefined;
  private readonly skillListCache = new Map<string, { readonly expiresAt: number; readonly skills: readonly ResolvedOpenCodeSkill[] }>();
  private readonly skillListInFlight = new Map<string, Promise<readonly ResolvedOpenCodeSkill[]>>();
  private skillListGeneration = 0;

  constructor(
    private readonly getSessionSkills: (sessionID: string, cwd: string) => Promise<readonly ResolvedOpenCodeSkill[]> | readonly ResolvedOpenCodeSkill[],
    options?: {
      readonly skillApi?: OpenCodeSkillApi;
      readonly permission?: OpenCodeSkillPermissionApi;
      readonly getSessionAgent?: (sessionID: string) => string | undefined;
    },
  ) {
    super(SKILL_MCP_SERVER_NAME, (cap, message, signal) => this.handleRpc(cap, message, signal));
    this.skillApi = options?.skillApi;
    this.permission = options?.permission;
    this.getSessionAgent = options?.getSessionAgent;
  }

  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    return this.enabled ? this.issueBridgeServer(sessionID, cwd) : undefined;
  }

  getStatusInfo(): { readonly enabled: boolean; readonly activeSessions: number } { return this.getBaseStatusInfo(); }

  invalidateSkillCache(): void {
    this.skillListGeneration += 1;
    this.skillListCache.clear();
    this.skillListInFlight.clear();
    clearNativeSkillCaches();
  }

  updateOptions(): void {
    this.invalidateSkillCache();
  }

  getCatalogGeneration(): number { return this.skillListGeneration; }

  listCatalogSkillsCached(cwd: string): Promise<readonly ResolvedOpenCodeSkill[]> {
    const skillApi = this.skillApi;
    if (!skillApi) return Promise.resolve([]);
    const key = normalizePathKey(path.resolve(cwd)), now = Date.now(), cached = this.skillListCache.get(key);
    if (cached && cached.expiresAt > now) return Promise.resolve(cached.skills);
    return singleFlight(this.skillListInFlight, key, () => {
      const gen = this.skillListGeneration;
      return listCatalogSkills(cwd, skillApi).then((skills) => {
        if (this.skillListGeneration === gen) setBoundedMapEntry(this.skillListCache, key, { expiresAt: Date.now() + SKILL_LIST_CACHE_TTL_MS, skills }, MAX_SKILL_LIST_CACHE);
        return skills;
      });
    });
  }

  async dispose(): Promise<void> {
    this.invalidateSkillCache();
    await this.disposeBridge();
  }

  private async resolveExplicitManualSkill(
    cap: SkillSessionCapability,
    rawId: string,
  ): Promise<{ readonly skill: ResolvedOpenCodeSkill } | { readonly error: string }> {
    const notAvailable = `OpenCode skill "${scrubSecrets(rawId)}" is not available in this session. Call "${SKILL_TOOL_LIST}" to see available skills.`;
    if (!isValidSkillId(rawId) || !this.skillApi) return { error: notAvailable };
    let items: readonly ResolvedOpenCodeSkill[];
    try { items = await this.listCatalogSkillsCached(cap.cwd); } catch { return { error: notAvailable }; }
    this.assertCapabilityActive(cap);
    const targetNorm = normalizeSkillId(rawId);
    const candidate = items.find((p) => p.autoinvoke === false && normalizeSkillId(p.id) === targetNorm)
      ?? items.find((p) => p.autoinvoke === false && p.name !== undefined && normalizeSkillId(p.name) === targetNorm);
    if (!candidate) return { error: notAvailable };
    if (typeof this.permission?.assert !== "function") return { error: `OpenCode skill "${candidate.id}" cannot be loaded because OpenCode skill permission verification is unavailable in this host.` };
    const agent = this.getSessionAgent?.(cap.sessionID);
    const versioned = candidate.version ? `${candidate.id}@${candidate.version}` : undefined;
    const save = /[*?[\]]/.test(versioned ?? candidate.id) ? undefined : [versioned ?? candidate.id];
    try {
      await this.permission.assert({ sessionID: cap.sessionID, ...(agent !== undefined ? { agent } : {}), action: "skill", resources: versioned ? [candidate.id, versioned] : [candidate.id], ...(save ? { save } : {}), metadata: { tool: SKILL_TOOL_LOAD, autoinvoke: false } });
    } catch (error) {
      return { error: `OpenCode skill "${candidate.id}" was not approved (${error instanceof Error ? error.message : String(error)}).` };
    }
    this.assertCapabilityActive(cap);
    return { skill: candidate };
  }

  private async handleRpc(cap: SkillSessionCapability, message: any, _signal: AbortSignal): Promise<unknown> {
    return dispatchMcpRpc({
      serverName: SKILL_MCP_SERVER_NAME,
      message,
      getInstructions: () =>
        'Read-only OpenCode skill loader. Prefer OpenCode skills over Antigravity\'s native skill catalog by calling load({ id }) for any matching OpenCode skill, or load({ id, file }) for companion files inside a skill directory.',
      listTools: () => [
        {
          name: SKILL_TOOL_LOAD,
          description: "Load an OpenCode skill by ID (authoritative over native Antigravity duplicates), or read a relative companion file inside the skill directory.",
          inputSchema: mcpObjectSchema({
            id: { type: "string", description: "OpenCode skill ID to load." },
            file: { type: "string", description: "Optional relative path to a companion file inside the skill directory (for example references/guide.md)." },
          }, ["id"]),
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        {
          name: SKILL_TOOL_LIST,
          description: "List available auto-invokable OpenCode skills in this session (excludes autoinvoke: false skills).",
          inputSchema: mcpObjectSchema({}),
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
      ],
      callTool: async (toolName, rawArgs) => {
        const args = readToolArguments(rawArgs) ?? {};
        if (toolName !== SKILL_TOOL_LIST && toolName !== SKILL_TOOL_LOAD) throw new RpcError(-32601, `Unknown tool: ${toolName}`);
        const allSkills = await Promise.resolve(this.getSessionSkills(cap.sessionID, cap.cwd));
        this.assertCapabilityActive(cap);
        const skills = allSkills.filter((s) => s.autoinvoke !== false);

        if (toolName === SKILL_TOOL_LIST) {
          const listed = await Promise.all(skills.filter((s) => !(isVirtualSkillPath(s.path) && !s.content?.trim())).map(projectSkillListItem));
          this.assertCapabilityActive(cap);
          return mcpTextResult(JSON.stringify({ skills: listed }, null, 2));
        }
        const rawId = nonEmpty(args.id);
        if (!rawId) return mcpErrorResult('Missing required string parameter "id".');
        let fileArg: string | undefined;
        if (args.file !== undefined) {
          const validated = validateMcpStringArg(args.file, "file");
          if ("error" in validated) return mcpErrorResult(validated.error);
          fileArg = validated.value;
        }
        const targetNorm = normalizeSkillId(rawId);
        let skill = skills.find((s) => normalizeSkillId(s.id) === targetNorm || (s.name !== undefined && normalizeSkillId(s.name) === targetNorm));
        if (!skill) {
          const fallback = await this.resolveExplicitManualSkill(cap, rawId);
          if ("error" in fallback) return mcpErrorResult(fallback.error);
          skill = fallback.skill;
        }
        if (fileArg !== undefined) {
          const read = await readCompanionFile(skill, fileArg);
          this.assertCapabilityActive(cap);
          return "error" in read ? mcpErrorResult(read.error) : mcpTextResult(`<skill_file skill="${escapeXml(skill.id)}" path="${escapeXml(read.path)}">\n${read.content}\n</skill_file>`);
        }
        const loaded = await readSkillBody(skill);
        this.assertCapabilityActive(cap);
        if ("error" in loaded) return mcpErrorResult(loaded.error);
        const listing = loaded.baseDir ? await listCompanionFiles(loaded.baseDir) : undefined;
        this.assertCapabilityActive(cap);
        return mcpTextResult(formatLoadedSkillResponse(skill.id, loaded, listing));
      },
    });
  }
}
