import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { AcpHttpMcpServer } from "./code-mode-config.js";
import {
  LoopbackMcpHttpServer,
  RpcError,
  assertCapabilityActive,
  dispatchMcpRpc,
  mcpObjectSchema,
  mcpTextResult,
  normalizePathKey,
  readToolArguments,
  revokeSessionCapability,
  validateMcpStringArg,
  type McpSessionCapability,
} from "./mcp-http.js";
import { isPathInsideRoot, isSensitiveRelativePath, scrubSecrets } from "./security.mjs";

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
const isValidSkillId = (id: string) => Boolean(id && id.length <= 200 && !id.includes("..") && !id.includes("\\") && !id.startsWith("/") && !id.endsWith("/") && !/[\x00-\x1f\x7f]/.test(id));
export const isVirtualSkillPath = (filePath: unknown): boolean => typeof filePath === "string" && /^skill:\/\//i.test(filePath.trim());
const isAnyVirtualSkillPath = (skillPath: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(skillPath);

function parseSkillXmlBlocks(text: string, seen: Set<string>, out: OpenCodeSkillEntry[]): void {
  for (const block of text.matchAll(/<skill>([\s\S]*?)<\/skill>/g)) {
    const body = block[1] ?? "";
    const id = decodeXmlEntities(/<id>([\s\S]*?)<\/id>/.exec(body)?.[1] ?? "").trim();
    if (!isValidSkillId(id)) continue;
    const norm = normalizeSkillId(id);
    if (seen.has(norm)) continue;
    const descRaw = /<description>([\s\S]*?)<\/description>/.exec(body)?.[1] ?? "";
    seen.add(norm);
    out.push({ id, description: decodeXmlEntities(descRaw).replace(/\s+/g, " ").trim() });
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

function extractOpenCodeSkillEntriesFromSystem(system: unknown, seen: Set<string>, out: OpenCodeSkillEntry[]): void {
  if (!Array.isArray(system) || system.length <= 1) return;
  for (const part of system.slice(1) as readonly any[]) {
    for (const entry of Array.isArray(part?.metadata?.experimental?.instructions) ? part.metadata.experimental.instructions : []) {
      if (entry?.key === "core/skill-guidance" && typeof entry?.text === "string") parseSkillXmlBlocks(entry.text, seen, out);
    }
  }
}

export function extractOpenCodeSkillEntries(system: unknown, messages?: unknown): OpenCodeSkillEntry[] {
  const seen = new Set<string>();
  const out: OpenCodeSkillEntry[] = [];
  extractOpenCodeSkillEntriesFromSystem(system, seen, out);
  for (const msg of Array.isArray(messages) ? (messages as readonly any[]) : []) {
    if (msg?.role !== "system") continue;
    const texts = typeof msg.content === "string"
      ? [msg.content]
      : Array.isArray(msg.content)
        ? msg.content.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text)
        : [];
    for (const text of texts) {
      const delta = extractNewSkillsDeltaSection(text);
      if (delta) parseSkillXmlBlocks(delta, seen, out);
    }
  }
  return out;
}

async function tryRealpathKeyAsync(p: string): Promise<string | undefined> {
  try { return normalizePathKey(await fs.promises.realpath(p)); } catch { return undefined; }
}

function tryRealpathKey(p: string): string | undefined {
  try { return normalizePathKey(fs.realpathSync.native(p)); } catch { return undefined; }
}

type FileReadErrorCode = "stat" | "not_file" | "too_large" | "read" | "binary";

function readValidatedUtf8File(filePath: string, maxBytes = MAX_SKILL_CONTENT_BYTES): { readonly content: string } | { readonly errorCode: FileReadErrorCode } {
  let stat: fs.Stats;
  try { stat = fs.statSync(filePath); } catch { return { errorCode: "stat" }; }
  if (!stat.isFile()) return { errorCode: "not_file" };
  if (stat.size > maxBytes) return { errorCode: "too_large" };
  let buf: Buffer;
  try { buf = fs.readFileSync(filePath); } catch { return { errorCode: "read" }; }
  return buf.includes(0) ? { errorCode: "binary" } : { content: buf.toString("utf8") };
}

function formatFileReadError(code: FileReadErrorCode, kind: "companion" | "skill", label: string): { readonly error: string } {
  const msgs: Record<FileReadErrorCode, string> = kind === "companion"
    ? {
        stat: `Companion file "${label}" could not be read.`,
        not_file: `Companion path "${label}" is not a file.`,
        too_large: `Companion file "${label}" exceeds the ${MAX_SKILL_CONTENT_BYTES}-byte limit.`,
        read: `Failed to read companion file "${label}".`,
        binary: `Companion file "${label}" appears to be binary.`,
      }
    : {
        stat: `Failed to read skill "${label}" from disk.`,
        not_file: `Skill "${label}" path is not a readable file.`,
        too_large: `Skill "${label}" exceeds the ${MAX_SKILL_CONTENT_BYTES}-byte limit.`,
        read: `Failed to read skill "${label}" from disk.`,
        binary: `Skill "${label}" appears to be binary.`,
      };
  return { error: msgs[code] };
}

const MAX_STRIPPED_SKILL_FILE_CACHE = 128;
const MAX_SKILL_DIR_CACHE = 128;
const MAX_NATIVE_SKILL_DIR_CACHE = 64;
const MAX_SKILL_INSTRUCTION_BLOCK_CACHE = 64;
interface StrippedSkillFileCacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly stripped: string | undefined;
  realpathKey?: string;
}
let nativeSkillCacheGeneration = 0;
const nativeSkillDirCache = new Map<string, { readonly expiresAt: number; readonly paths: ReadonlyMap<string, string> }>();
const nativeSkillDirRefreshInFlight = new Map<string, number>();
const nativeSkillDirScanInFlight = new Map<string, Promise<ReadonlyMap<string, string>>>();
const strippedSkillFileCache = new Map<string, StrippedSkillFileCacheEntry>();
const skillDirCache = new Map<string, { readonly mtimeMs: number; readonly dir: string | undefined }>();
const skillInstructionBlockCache = new Map<string, { readonly expiresAt: number; readonly value: string | undefined }>();

export function clearNativeSkillCaches(): void {
  nativeSkillCacheGeneration += 1;
  nativeSkillDirCache.clear();
  nativeSkillDirRefreshInFlight.clear();
  nativeSkillDirScanInFlight.clear();
  strippedSkillFileCache.clear();
  skillDirCache.clear();
  skillInstructionBlockCache.clear();
}

export function skillBridgeCacheSizesForTests(): {
  readonly strippedSkillFiles: number;
  readonly skillDirectories: number;
  readonly instructionBlocks: number;
  readonly nativeSkillDirs: number;
} {
  return {
    strippedSkillFiles: strippedSkillFileCache.size,
    skillDirectories: skillDirCache.size,
    instructionBlocks: skillInstructionBlockCache.size,
    nativeSkillDirs: nativeSkillDirCache.size,
  };
}

function evictOldest<K, V>(cache: Map<K, V>, maxEntries: number): void {
  while (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
}

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (!cache.has(key)) evictOldest(cache, maxEntries);
  cache.set(key, value);
}

function setStrippedSkillFile(filePath: string, entry: StrippedSkillFileCacheEntry): void {
  const prev = strippedSkillFileCache.get(filePath);
  if (entry.realpathKey === undefined && prev && prev.mtimeMs === entry.mtimeMs && prev.size === entry.size && prev.realpathKey !== undefined) {
    entry.realpathKey = prev.realpathKey;
  }
  setBoundedCache(strippedSkillFileCache, filePath, entry, MAX_STRIPPED_SKILL_FILE_CACHE);
}

const stripFrontmatter = (t: string) => t.replace(/\r\n/g, "\n").trim().replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
const isSensitiveCompanion = (rel: string) => isSensitiveRelativePath(rel, { blockGitDir: true, blockColonSegments: true });

function readCachedRealpathKeySync(filePath: string, stat: fs.Stats): string | undefined {
  const cached = strippedSkillFileCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.realpathKey !== undefined) {
    return cached.realpathKey;
  }
  const key = tryRealpathKey(filePath);
  if (key !== undefined && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    cached.realpathKey = key;
  }
  return key;
}

async function readCachedRealpathKeyAsync(filePath: string, stat: fs.Stats): Promise<string | undefined> {
  const cached = strippedSkillFileCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.realpathKey !== undefined) {
    return cached.realpathKey;
  }
  const key = await tryRealpathKeyAsync(filePath);
  if (key !== undefined && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    cached.realpathKey = key;
  }
  return key;
}

function readStrippedSkillFileWithStatSync(filePath: string, stat: fs.Stats, realpathKey?: string): string | undefined {
  const cached = strippedSkillFileCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    if (realpathKey !== undefined && cached.realpathKey === undefined) cached.realpathKey = realpathKey;
    return cached.stripped;
  }
  if (stat.size > MAX_SKILL_CONTENT_BYTES) {
    setStrippedSkillFile(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, stripped: undefined, ...(realpathKey !== undefined ? { realpathKey } : {}) });
    return undefined;
  }
  let buf: Buffer;
  try { buf = fs.readFileSync(filePath); } catch { return undefined; }
  const stripped = buf.includes(0) ? undefined : stripFrontmatter(buf.toString("utf8"));
  setStrippedSkillFile(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, stripped, ...(realpathKey !== undefined ? { realpathKey } : {}) });
  return stripped;
}

async function readStrippedSkillFileWithStatAsync(filePath: string, stat: fs.Stats, realpathKey?: string): Promise<string | undefined> {
  const cached = strippedSkillFileCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    if (realpathKey !== undefined && cached.realpathKey === undefined) cached.realpathKey = realpathKey;
    return cached.stripped;
  }
  if (stat.size > MAX_SKILL_CONTENT_BYTES) {
    setStrippedSkillFile(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, stripped: undefined, ...(realpathKey !== undefined ? { realpathKey } : {}) });
    return undefined;
  }
  let buf: Buffer;
  try { buf = await fs.promises.readFile(filePath); } catch { return undefined; }
  const stripped = buf.includes(0) ? undefined : stripFrontmatter(buf.toString("utf8"));
  setStrippedSkillFile(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, stripped, ...(realpathKey !== undefined ? { realpathKey } : {}) });
  return stripped;
}

function isIdenticalToNativeSkill(skill: ResolvedOpenCodeSkill, nativePath: string): boolean {
  let nativeStat: fs.Stats;
  try { nativeStat = fs.statSync(nativePath); } catch { return false; }
  if (!nativeStat.isFile()) return false;
  let ocStat: fs.Stats | undefined;
  let ocRealpath: string | undefined;
  let nativeRealpath: string | undefined;
  if (skill.content === undefined && skill.path) {
    try { ocStat = fs.statSync(skill.path); } catch { ocStat = undefined; }
    if (ocStat?.isFile()) {
      ocRealpath = readCachedRealpathKeySync(skill.path, ocStat);
      nativeRealpath = readCachedRealpathKeySync(nativePath, nativeStat);
      if (ocRealpath && nativeRealpath && ocRealpath === nativeRealpath) {
        if (!strippedSkillFileCache.has(nativePath)) setStrippedSkillFile(nativePath, { mtimeMs: nativeStat.mtimeMs, size: nativeStat.size, stripped: undefined, realpathKey: nativeRealpath });
        if (!strippedSkillFileCache.has(skill.path)) setStrippedSkillFile(skill.path, { mtimeMs: ocStat.mtimeMs, size: ocStat.size, stripped: undefined, realpathKey: ocRealpath });
        return true;
      }
    }
  }
  const nativeStripped = readStrippedSkillFileWithStatSync(nativePath, nativeStat, nativeRealpath);
  if (nativeStripped === undefined) return false;
  const openCodeStripped = skill.content !== undefined
    ? stripFrontmatter(skill.content)
    : skill.path && ocStat?.isFile()
      ? readStrippedSkillFileWithStatSync(skill.path, ocStat, ocRealpath)
      : undefined;
  return openCodeStripped !== undefined && openCodeStripped === nativeStripped;
}

async function isIdenticalToNativeSkillAsync(skill: ResolvedOpenCodeSkill, nativePath: string): Promise<boolean> {
  let nativeStat: fs.Stats;
  try { nativeStat = await fs.promises.stat(nativePath); } catch { return false; }
  if (!nativeStat.isFile()) return false;
  let ocStat: fs.Stats | undefined;
  let ocRealpath: string | undefined;
  let nativeRealpath: string | undefined;
  if (skill.content === undefined && skill.path) {
    try { ocStat = await fs.promises.stat(skill.path); } catch { ocStat = undefined; }
    if (ocStat?.isFile()) {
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

function readCatalogVersion(info: Record<string, unknown>): string | undefined {
  const value = info.version;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && !/\s/.test(trimmed) && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : undefined;
}

function readCatalogOriginServer(info: Record<string, unknown>, skillPath: string | undefined): string | undefined {
  for (const key of ["originServer", "serverName", "mcpServer", "originServerName", "server"] as const) {
    const cleaned = cleanCatalogToken(info[key]);
    if (cleaned) return cleaned;
  }
  const origin = info.origin;
  if (typeof origin === "string") {
    const cleaned = cleanCatalogToken(origin);
    if (cleaned) return cleaned;
  } else if (origin && typeof origin === "object" && !Array.isArray(origin)) {
    const record = origin as Record<string, unknown>;
    for (const key of ["server", "serverName", "name", "mcpServer", "originServer"] as const) {
      const cleaned = cleanCatalogToken(record[key]);
      if (cleaned) return cleaned;
    }
  }
  return originServerFromVirtualPath(skillPath);
}

function resolveSkillOriginServer(skill: ResolvedOpenCodeSkill): string | undefined {
  return cleanCatalogToken(skill.originServer) ?? originServerFromVirtualPath(skill.path);
}

async function listCatalogSkills(cwd: string, skillApi: OpenCodeSkillApi): Promise<ResolvedOpenCodeSkill[]> {
  const listed = await Promise.resolve(skillApi.list({ location: { directory: cwd } }));
  const entries = Array.isArray(listed?.data) ? (listed.data as ReadonlyArray<Record<string, unknown>>) : [];
  const out: ResolvedOpenCodeSkill[] = [];
  for (const info of entries) {
    const id = typeof info.id === "string" ? info.id.trim() : "";
    if (!isValidSkillId(id)) continue;
    const skillPath = typeof info.path === "string" && info.path.trim() ? info.path.trim() : undefined;
    const name = typeof info.name === "string" && info.name.trim() ? info.name.trim() : undefined;
    const version = readCatalogVersion(info);
    const originServer = readCatalogOriginServer(info, skillPath);
    out.push({
      id,
      ...(name ? { name } : {}),
      description: typeof info.description === "string" ? info.description.replace(/\s+/g, " ").trim() : "",
      ...(typeof info.autoinvoke === "boolean" ? { autoinvoke: info.autoinvoke } : {}),
      ...(skillPath ? { path: skillPath } : {}),
      ...(typeof info.content === "string" ? { content: info.content } : {}),
      ...(version ? { version } : {}),
      ...(originServer ? { originServer } : {}),
    });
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
  for (const s of catalog) {
    const k = normalizeSkillId(s.id);
    if (!lookup.has(k)) lookup.set(k, s);
  }
  for (const s of catalog) {
    if (s.name) {
      const k = normalizeSkillId(s.name);
      if (!lookup.has(k)) lookup.set(k, s);
    }
  }
  return entries.flatMap((entry) => {
    const info = lookup.get(normalizeSkillId(entry.id));
    if (!info || info.autoinvoke === false) return [];
    return [{ id: entry.id, ...(info.name ? { name: info.name } : {}), description: entry.description || info.description, ...(info.path ? { path: info.path } : {}), ...(info.content !== undefined ? { content: info.content } : {}), ...(info.version ? { version: info.version } : {}), ...(info.originServer ? { originServer: info.originServer } : {}) }];
  });
}

export interface BuildOpenCodeSkillsInstructionOptions {
  readonly useMcp?: boolean;
  readonly homeDir?: string;
  readonly catalogGen?: number;
  readonly signature?: string;
}

function nativeSkillRoots(cwd: string, homeDir: string): readonly string[] {
  return [
    path.join(cwd, ".gemini", "skills"),
    path.join(cwd, ".agents", "skills"),
    path.join(homeDir, ".gemini", "config", "skills"),
    path.join(homeDir, ".gemini", "skills"),
    path.join(homeDir, ".agents", "skills"),
  ];
}

function scanNativeSkillDirsSync(cwd: string, homeDir: string): ReadonlyMap<string, string> {
  const scanned = new Map<string, string>();
  for (const root of nativeSkillRoots(cwd, homeDir)) {
    let names: string[];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      const k = normalizeSkillId(name);
      if (scanned.has(k)) continue;
      const cand = path.join(root, name, "SKILL.md");
      try { if (fs.statSync(cand).isFile()) scanned.set(k, cand); } catch {}
    }
  }
  return scanned;
}

async function scanNativeSkillDirsAsync(cwd: string, homeDir: string): Promise<ReadonlyMap<string, string>> {
  const perRoot = await Promise.all(
    nativeSkillRoots(cwd, homeDir).map(async (root) => {
      let names: string[];
      try { names = await fs.promises.readdir(root); } catch { return [] as Array<readonly [string, string]>; }
      const checked = await Promise.all(
        names.map(async (name) => {
          const cand = path.join(root, name, "SKILL.md");
          try {
            if ((await fs.promises.stat(cand)).isFile()) return [normalizeSkillId(name), cand] as const;
          } catch {}
          return undefined;
        }),
      );
      return checked.filter((entry): entry is readonly [string, string] => entry !== undefined);
    }),
  );
  const scanned = new Map<string, string>();
  for (const entries of perRoot) {
    for (const [k, cand] of entries) {
      if (!scanned.has(k)) scanned.set(k, cand);
    }
  }
  return scanned;
}

function refreshNativeSkillDirsAsync(scanCacheKey: string, cwd: string, homeDir: string, gen: number): void {
  if (nativeSkillDirRefreshInFlight.has(scanCacheKey)) return;
  nativeSkillDirRefreshInFlight.set(scanCacheKey, gen);
  void scanNativeSkillDirsAsync(cwd, homeDir)
    .then((paths) => {
      if (nativeSkillCacheGeneration !== gen) return;
      setBoundedCache(nativeSkillDirCache, scanCacheKey, { expiresAt: Date.now() + SKILL_LIST_CACHE_TTL_MS, paths }, MAX_NATIVE_SKILL_DIR_CACHE);
    })
    .catch(() => {})
    .finally(() => {
      if (nativeSkillDirRefreshInFlight.get(scanCacheKey) === gen) nativeSkillDirRefreshInFlight.delete(scanCacheKey);
    });
}

function getNativeSkillDirsSync(scanCacheKey: string, cwd: string, homeDir: string): ReadonlyMap<string, string> {
  const now = Date.now();
  const cachedDir = nativeSkillDirCache.get(scanCacheKey);
  if (cachedDir) {
    if (cachedDir.expiresAt <= now) refreshNativeSkillDirsAsync(scanCacheKey, cwd, homeDir, nativeSkillCacheGeneration);
    return cachedDir.paths;
  }
  const paths = scanNativeSkillDirsSync(cwd, homeDir);
  setBoundedCache(nativeSkillDirCache, scanCacheKey, { expiresAt: now + SKILL_LIST_CACHE_TTL_MS, paths }, MAX_NATIVE_SKILL_DIR_CACHE);
  return paths;
}

async function getNativeSkillDirsAsync(scanCacheKey: string, cwd: string, homeDir: string): Promise<ReadonlyMap<string, string>> {
  const now = Date.now();
  const gen = nativeSkillCacheGeneration;
  const cachedDir = nativeSkillDirCache.get(scanCacheKey);
  if (cachedDir) {
    if (cachedDir.expiresAt <= now) refreshNativeSkillDirsAsync(scanCacheKey, cwd, homeDir, gen);
    return cachedDir.paths;
  }
  const inflightKey = `${gen}\0${scanCacheKey}`;
  const inflight = nativeSkillDirScanInFlight.get(inflightKey);
  if (inflight) return inflight;
  const promise = scanNativeSkillDirsAsync(cwd, homeDir)
    .then((paths) => {
      if (nativeSkillCacheGeneration === gen) {
        setBoundedCache(nativeSkillDirCache, scanCacheKey, { expiresAt: Date.now() + SKILL_LIST_CACHE_TTL_MS, paths }, MAX_NATIVE_SKILL_DIR_CACHE);
      }
      return paths;
    })
    .finally(() => {
      if (nativeSkillDirScanInFlight.get(inflightKey) === promise) nativeSkillDirScanInFlight.delete(inflightKey);
    });
  nativeSkillDirScanInFlight.set(inflightKey, promise);
  return promise;
}

function buildSkillInstructionCacheKey(
  skills: readonly (OpenCodeSkillEntry | ResolvedOpenCodeSkill)[],
  cwd: string,
  homeDir: string,
  useMcp: boolean,
  catalogGen: number,
  explicitSignature?: string,
): string {
  const sig = explicitSignature !== undefined
    ? `sig:${explicitSignature}`
    : JSON.stringify(skills.map((raw) => {
        const s = "path" in raw || "content" in raw || "autoinvoke" in raw ? (raw as ResolvedOpenCodeSkill) : undefined;
        return [raw.id, raw.description, s?.autoinvoke ?? "", s?.path ?? "", s?.content ?? ""];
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
  const desc = skill.description.replace(/\s+/g, " ").trim();
  const trimmed = desc.length > SKILL_DESCRIPTION_MAX_CHARS ? `${desc.slice(0, SKILL_DESCRIPTION_MAX_CHARS)}...` : desc;
  const tag = hasNative ? " (overrides native)" : "";
  if (useMcp) return trimmed ? `- ${skill.id}${tag}: ${trimmed}` : `- ${skill.id}${tag}`;
  if (skill.path) return trimmed ? `- ${skill.id}${tag}: ${trimmed} (path: ${skill.path})` : `- ${skill.id}${tag} (path: ${skill.path})`;
  return undefined;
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

export function buildOpenCodeSkillsInstructionBlock(
  skills: readonly (OpenCodeSkillEntry | ResolvedOpenCodeSkill)[],
  cwd: string,
  options?: BuildOpenCodeSkillsInstructionOptions,
): string | undefined {
  if (skills.length === 0) return undefined;
  const useMcp = options?.useMcp !== false;
  const homeDir = options?.homeDir ?? os.homedir();
  const catalogGen = options?.catalogGen ?? nativeSkillCacheGeneration;
  const now = Date.now();
  const blockKey = buildSkillInstructionCacheKey(skills, cwd, homeDir, useMcp, catalogGen, options?.signature);
  const cachedBlock = skillInstructionBlockCache.get(blockKey);
  if (cachedBlock && cachedBlock.expiresAt > now) return cachedBlock.value;

  const scanCacheKey = `${normalizePathKey(cwd)}\0${normalizePathKey(homeDir)}`;
  const nativePaths = getNativeSkillDirsSync(scanCacheKey, cwd, homeDir);
  const detailed: string[] = [];
  const mirrored: string[] = [];
  for (const raw of skills) {
    const skill = normalizeCandidateSkill(raw, useMcp);
    if (!skill) continue;
    const nativePath = nativePaths.get(normalizeSkillId(skill.id));
    if (nativePath && isIdenticalToNativeSkill(skill, nativePath)) {
      if (useMcp) mirrored.push(skill.id);
      continue;
    }
    const line = formatSkillLine(skill, Boolean(nativePath), useMcp);
    if (line) detailed.push(line);
  }
  const value = formatOpenCodeSkillsInstructionBlock(detailed, mirrored, useMcp);
  setBoundedCache(skillInstructionBlockCache, blockKey, { expiresAt: Date.now() + SKILL_LIST_CACHE_TTL_MS, value }, MAX_SKILL_INSTRUCTION_BLOCK_CACHE);
  return value;
}

export async function buildOpenCodeSkillsInstructionBlockAsync(
  skills: readonly (OpenCodeSkillEntry | ResolvedOpenCodeSkill)[],
  cwd: string,
  options?: BuildOpenCodeSkillsInstructionOptions,
): Promise<string | undefined> {
  if (skills.length === 0) return undefined;
  const useMcp = options?.useMcp !== false;
  const homeDir = options?.homeDir ?? os.homedir();
  const catalogGen = options?.catalogGen ?? nativeSkillCacheGeneration;
  const cacheGen = nativeSkillCacheGeneration;
  const now = Date.now();
  const blockKey = buildSkillInstructionCacheKey(skills, cwd, homeDir, useMcp, catalogGen, options?.signature);
  const cachedBlock = skillInstructionBlockCache.get(blockKey);
  if (cachedBlock && cachedBlock.expiresAt > now) return cachedBlock.value;

  const scanCacheKey = `${normalizePathKey(cwd)}\0${normalizePathKey(homeDir)}`;
  const nativePaths = await getNativeSkillDirsAsync(scanCacheKey, cwd, homeDir);
  const candidates = skills.flatMap((raw) => {
    const skill = normalizeCandidateSkill(raw, useMcp);
    return skill ? [{ skill, nativePath: nativePaths.get(normalizeSkillId(skill.id)) }] : [];
  });
  const comparisons = await Promise.all(
    candidates.map(async ({ skill, nativePath }) => ({
      skill,
      nativePath,
      identical: nativePath ? await isIdenticalToNativeSkillAsync(skill, nativePath) : false,
    })),
  );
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
  if (nativeSkillCacheGeneration === cacheGen) {
    setBoundedCache(skillInstructionBlockCache, blockKey, { expiresAt: Date.now() + SKILL_LIST_CACHE_TTL_MS, value }, MAX_SKILL_INSTRUCTION_BLOCK_CACHE);
  }
  return value;
}

const escapeXml = (value: string) => value.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));

function capUtf8Output(text: string, maxBytes = MAX_SKILL_CONTENT_BYTES): string {
  if (text.length * 3 <= maxBytes) return text;
  const full = Buffer.from(text, "utf8");
  if (full.byteLength <= maxBytes) return text;
  const marker = "\n... [truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const sliceUtf8 = (limit: number) => {
    let cut = Math.min(limit, full.byteLength);
    while (cut > 0 && (full[cut] & 0xc0) === 0x80) cut -= 1;
    return full.subarray(0, cut).toString("utf8");
  };
  return maxBytes <= markerBytes ? sliceUtf8(maxBytes) : `${sliceUtf8(maxBytes - markerBytes)}${marker}`;
}

function resolveSkillDirectory(skill: ResolvedOpenCodeSkill): string | undefined {
  if (!skill.path) return undefined;
  let stat: fs.Stats;
  try { stat = fs.statSync(skill.path); } catch { return undefined; }
  const cached = skillDirCache.get(skill.path);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.dir;
  let dir: string | undefined;
  try { dir = fs.realpathSync.native(stat.isDirectory() ? skill.path : path.dirname(skill.path)); } catch { dir = undefined; }
  if (!skillDirCache.has(skill.path)) evictOldest(skillDirCache, MAX_SKILL_DIR_CACHE);
  skillDirCache.set(skill.path, { mtimeMs: stat.mtimeMs, dir });
  return dir;
}

async function listCompanionFiles(realDir: string): Promise<{ readonly files: string[]; readonly truncated: boolean }> {
  const files: string[] = [];
  let scanCapped = false;
  const visited = new Set<string>([normalizePathKey(realDir)]);
  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (scanCapped || depth > MAX_COMPANION_DEPTH) return;
    let entries: fs.Dirent[];
    try { entries = (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const entry of entries) {
      if (scanCapped) return;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (depth === 0 && entry.name.toLowerCase() === "skill.md") continue;
      if (isSensitiveCompanion(rel)) continue;
      let targetPath = path.join(dir, entry.name);
      let isDir = entry.isDirectory(), isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try { targetPath = await fs.promises.realpath(targetPath); } catch { continue; }
        let st: fs.Stats;
        try { st = await fs.promises.stat(targetPath); } catch { continue; }
        if (!isPathInsideRoot(realDir, targetPath)) continue;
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
  return { files: files.slice(0, MAX_COMPANION_FILES), truncated };
}

function readCompanionFile(
  skill: ResolvedOpenCodeSkill,
  relativeFile: string,
): { readonly path: string; readonly content: string } | { readonly error: string } {
  const raw = relativeFile.trim();
  if (!raw || raw.includes("\0")) return { error: "Companion file path must be a non-empty relative path." };
  const normalized = raw.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return { error: "Companion file path must be relative to the skill directory." };
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "..")) return { error: "Companion file path must stay inside the skill directory." };
  if (isSensitiveCompanion(normalized)) return { error: `Refused to read sensitive path "${relativeFile}".` };
  const realDir = resolveSkillDirectory(skill);
  if (!realDir) return { error: `Skill "${skill.id}" has no on-disk directory for companion files.` };
  const candidate = path.resolve(realDir, ...segments);
  if (!isPathInsideRoot(realDir, candidate)) return { error: "Companion file path escapes the skill directory." };
  let realCandidate: string;
  try { realCandidate = fs.realpathSync.native(candidate); } catch { return { error: `Companion file "${relativeFile}" was not found in skill "${skill.id}".` }; }
  if (!isPathInsideRoot(realDir, realCandidate)) return { error: "Companion file symlink target escapes the skill directory." };
  const realRel = path.relative(realDir, realCandidate).replaceAll("\\", "/");
  if (isSensitiveCompanion(realRel)) return { error: `Refused to read sensitive path "${relativeFile}".` };
  const read = readValidatedUtf8File(realCandidate);
  return "errorCode" in read ? formatFileReadError(read.errorCode, "companion", relativeFile) : { path: realRel, content: capUtf8Output(scrubSecrets(read.content)) };
}

function readSkillBody(skill: ResolvedOpenCodeSkill): { readonly content: string; readonly baseDir?: string } | { readonly error: string } {
  if (isVirtualSkillPath(skill.path) && !skill.content?.trim()) return { error: `Skill "${skill.id}" comes from an MCP server (skill://) and cannot be loaded through opencode-skill.` };
  const baseDir = resolveSkillDirectory(skill);
  const fromInlineContent = skill.content !== undefined;
  let rawContent = skill.content;
  if (rawContent === undefined && skill.path) {
    const read = readValidatedUtf8File(skill.path);
    if ("errorCode" in read) return formatFileReadError(read.errorCode, "skill", skill.id);
    rawContent = read.content;
  }
  if (rawContent === undefined) return { error: `Skill "${skill.id}" has no readable content.` };
  const originServer = resolveSkillOriginServer(skill);
  const isVirtualPath = skill.path !== undefined && isAnyVirtualSkillPath(skill.path);
  const banner = fromInlineContent && !baseDir && (originServer || isVirtualPath)
    ? originServer
      ? `This skill comes from MCP server "${originServer}", not from this machine.\n\n`
      : `This skill comes from an external source, not from this machine.\n\n`
    : undefined;
  const scrubbed = scrubSecrets(rawContent);
  return { content: capUtf8Output(banner ? `${banner}${scrubbed}` : scrubbed), ...(baseDir ? { baseDir } : {}) };
}

interface SkillSessionCapability extends McpSessionCapability { cwd: string; }

export class SkillBridgeHost {
  private enabled = true;
  private readonly httpServer: LoopbackMcpHttpServer<SkillSessionCapability>;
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
    this.httpServer = new LoopbackMcpHttpServer<SkillSessionCapability>({
      label: "opencode-skill",
      maxBodyBytes: 1024 * 1024,
      formatError: (error) => scrubSecrets(error instanceof Error ? error.message : String(error)),
      onRpc: (cap, message, signal) => this.handleRpc(cap, message, signal),
    });
    this.skillApi = options?.skillApi;
    this.permission = options?.permission;
    this.getSessionAgent = options?.getSessionAgent;
  }

  get isEnabled(): boolean { return this.enabled; }

  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.enabled) return undefined;
    const normalizedCwd = path.resolve(cwd);
    return this.httpServer.issueSessionServer({
      sessionID,
      serverName: SKILL_MCP_SERVER_NAME,
      canReuse: (existing) => normalizePathKey(existing.cwd) === normalizePathKey(normalizedCwd),
      create: (base) => ({ ...base, cwd: normalizedCwd }),
      returnUndefinedOnDisposed: true,
    });
  }

  async revokeSession(sessionID: string): Promise<void> { revokeSessionCapability(this.httpServer, sessionID); }

  private assertCapabilityActive(cap: SkillSessionCapability): void {
    assertCapabilityActive(this.httpServer, cap, () => new Error("opencode-skill host has been shut down"), () => new Error("opencode-skill session access was revoked"));
  }

  getStatusInfo(): { readonly enabled: boolean; readonly activeSessions: number } {
    return { enabled: this.enabled, activeSessions: this.httpServer.capabilities.size };
  }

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
    if (!this.skillApi) return Promise.resolve([]);
    const key = normalizePathKey(path.resolve(cwd));
    const now = Date.now();
    const cached = this.skillListCache.get(key);
    if (cached && cached.expiresAt > now) return Promise.resolve(cached.skills);
    const inflight = this.skillListInFlight.get(key);
    if (inflight) return inflight;
    const gen = this.skillListGeneration;
    const promise = listCatalogSkills(cwd, this.skillApi)
      .then((skills) => {
        if (this.skillListGeneration === gen) {
          this.skillListCache.set(key, { expiresAt: Date.now() + SKILL_LIST_CACHE_TTL_MS, skills });
        }
        return skills;
      })
      .finally(() => {
        if (this.skillListInFlight.get(key) === promise) this.skillListInFlight.delete(key);
      });
    this.skillListInFlight.set(key, promise);
    return promise;
  }

  async dispose(): Promise<void> {
    this.enabled = false;
    this.invalidateSkillCache();
    await this.httpServer.dispose();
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
      let candidate = items.find((p) => p.autoinvoke === false && normalizeSkillId(p.id) === targetNorm);
      candidate ??= items.find((p) => p.autoinvoke === false && p.name !== undefined && normalizeSkillId(p.name) === targetNorm);
      if (!candidate) return { error: notAvailable };
      if (typeof this.permission?.assert !== "function") return { error: `OpenCode skill "${candidate.id}" cannot be loaded because OpenCode skill permission verification is unavailable in this host.` };
      const agent = this.getSessionAgent?.(cap.sessionID);
      const approval = candidate.version
        ? (() => { const versioned = `${candidate.id}@${candidate.version}`; return { resources: [candidate.id, versioned], save: [versioned] }; })()
        : { resources: [candidate.id], save: [candidate.id] };
      try {
        await this.permission.assert({ sessionID: cap.sessionID, ...(agent !== undefined ? { agent } : {}), action: "skill", resources: approval.resources, save: approval.save, metadata: { tool: SKILL_TOOL_LOAD, autoinvoke: false } });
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
        const allSkills = await Promise.resolve(this.getSessionSkills(cap.sessionID, cap.cwd));
        this.assertCapabilityActive(cap);
        const skills = allSkills.filter((s) => s.autoinvoke !== false);

        if (toolName === SKILL_TOOL_LIST) {
          return mcpTextResult(JSON.stringify({
            skills: skills.filter((s) => !(isVirtualSkillPath(s.path) && !s.content?.trim())).map((s) => ({
              id: s.id,
              ...(s.name && s.name !== s.id ? { name: s.name } : {}),
              description: scrubSecrets(s.description),
              hasDirectory: Boolean(resolveSkillDirectory(s)),
            })),
          }, null, 2));
        }
        if (toolName === SKILL_TOOL_LOAD) {
          const rawId = typeof args.id === "string" ? args.id.trim() : "";
          if (!rawId) return mcpTextResult('Missing required string parameter "id".', true);
          let fileArg: string | undefined;
          if (args.file !== undefined) {
            const validated = validateMcpStringArg(args.file, "file");
            if ("error" in validated) return mcpTextResult(validated.error, true);
            fileArg = validated.value;
          }
          const targetNorm = normalizeSkillId(rawId);
          let skill = skills.find((s) => normalizeSkillId(s.id) === targetNorm || (s.name !== undefined && normalizeSkillId(s.name) === targetNorm));
          if (!skill) {
            const fallback = await this.resolveExplicitManualSkill(cap, rawId);
            if ("error" in fallback) return mcpTextResult(scrubSecrets(fallback.error), true);
            skill = fallback.skill;
          }
          if (fileArg !== undefined) {
            const read = readCompanionFile(skill, fileArg);
            return "error" in read ? mcpTextResult(scrubSecrets(read.error), true) : mcpTextResult(`<skill_file skill="${escapeXml(skill.id)}" path="${escapeXml(read.path)}">\n${read.content}\n</skill_file>`);
          }
          const loaded = readSkillBody(skill);
          if ("error" in loaded) return mcpTextResult(scrubSecrets(loaded.error), true);
          const listing = loaded.baseDir ? await listCompanionFiles(loaded.baseDir) : undefined;
          const fileBlock = listing && listing.files.length > 0
            ? [
                ...(listing.truncated ? [`Note: companion file list sampled (first ${MAX_COMPANION_FILES} files).`] : []),
                "<skill_files>",
                ...listing.files.map((f) => `<file>${escapeXml(f)}</file>`),
                "</skill_files>",
              ].join("\n")
            : undefined;
          const meta = [
            `<skill_content id="${escapeXml(skill.id)}">`,
            ...(loaded.baseDir ? [`Base directory for this skill: ${loaded.baseDir}`, `To read companion files inside this skill directory, call opencode-skill "${SKILL_TOOL_LOAD}" with { "id": ${JSON.stringify(skill.id)}, "file": "<relative-path>" }.`] : []),
          ].join("\n");
          return mcpTextResult(`${meta}\n\n${fileBlock ? `${loaded.content}\n\n${fileBlock}` : loaded.content}\n</skill_content>`);
        }
        throw new RpcError(-32601, `Unknown tool: ${toolName}`);
      },
    });
  }
}
