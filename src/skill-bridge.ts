import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpHttpMcpServer } from "./code-mode-config.js";
import { dispatchBaseMcpMethod, LoopbackMcpHttpServer, RpcError, sha256, type McpSessionCapability } from "./mcp-http.js";
import { isPathInsideRoot, isSensitiveRelativePath, scrubSecrets } from "./security.mjs";

export const SKILL_MCP_SERVER_NAME = "opencode-skill";
export const SKILL_TOOL_LOAD = "load";
export const SKILL_TOOL_LIST = "list";

const SERVER_VERSION = "0.6.1";
const MAX_SKILL_CONTENT_BYTES = 256 * 1024;
const MAX_COMPANION_FILES = 30;
const MAX_COMPANION_DEPTH = 4;
const SKIPPED_COMPANION_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv"]);
const OPEN_CODE_SKILLS_MAX_CHARS = 6_000;
const SKILL_DESCRIPTION_MAX_CHARS = 240;

const OPEN_CODE_SKILLS_MCP_HEADER = [
  "[OpenCode skills]",
  "Prefer OpenCode skills over Antigravity's native skill catalog. When a task matches any OpenCode skill below (including skills also listed in Antigravity's native <skills> block), load it by calling the opencode-skill MCP \"load\" tool with { \"id\": \"<skill-id>\" } as the authoritative copy. Pass { \"id\": \"<skill-id>\", \"file\": \"<relative-path>\" } to read companion files inside a skill directory, or call \"list\" to view all available OpenCode skills.",
].join("\n");

const OPEN_CODE_SKILLS_READ_HEADER = [
  "[OpenCode skills]",
  "Prefer OpenCode skills over Antigravity's native skill catalog. When a task matches one below, load it by reading its SKILL.md path with read as the authoritative copy:",
].join("\n");

const OPEN_CODE_SKILLS_OMITTED = "... (additional OpenCode skills omitted; call opencode-skill list for the full catalog)";
const OPEN_CODE_SKILLS_READ_OMITTED = "... (additional OpenCode skills omitted)";
const XML_ENTITY_VALUES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** One OpenCode skill advertised through `core/skill-guidance` system instructions. */
export interface OpenCodeSkillEntry {
  readonly id: string;
  readonly description: string;
}

/** OpenCode skill resolved from `ctx.skill.list()` or an on-disk OpenCode skill root. */
export interface ResolvedOpenCodeSkill {
  readonly id: string;
  readonly name?: string;
  readonly description: string;
  readonly autoinvoke?: boolean;
  readonly path?: string;
  readonly content?: string;
}

/** Minimal `ctx.skill` interface required to query registered OpenCode skills. */
export interface OpenCodeSkillApi {
  list?(input?: { readonly location?: { readonly directory?: string } }): Promise<any>;
}

/** Minimal `ctx.permission` interface required to verify explicit manual skill loads. */
export interface OpenCodeSkillPermissionApi {
  assert?(input: {
    readonly sessionID: string;
    readonly agent?: string;
    readonly action: string;
    readonly resources: readonly string[];
    readonly metadata?: Record<string, unknown>;
  }): Promise<void>;
}

/** Matches ACP or MCP tool names belonging to the `opencode-skill` server. */
export const isOpenCodeSkillToolName = (name: string): boolean =>
  /^(?:mcp_)?opencode[-_]skill(?:_[0-9a-f]{8})?(?:_(?:load|list))?$/i.test(name.trim());

/** Normalizes a skill ID for case-insensitive matching on Windows. */
export const normalizeSkillId = (id: string): string => (process.platform === "win32" ? id.toLowerCase() : id);

function decodeXmlEntities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (match, name: string) => XML_ENTITY_VALUES[name] ?? match);
}

function isValidSkillId(id: string): boolean {
  if (!id || id.length > 200) return false;
  if (id.includes("..") || id.includes("\\") || id.startsWith("/") || id.endsWith("/")) return false;
  if (/[\x00-\x1f\x7f]/.test(id)) return false;
  return true;
}

const NEW_SKILLS_DELTA_HEADER_RE = /^New skills are available in addition to those previously listed:\s*$/m;

function parseSkillXmlBlocks(text: string, seen: Set<string>, out: OpenCodeSkillEntry[]): void {
  for (const block of text.matchAll(/<skill>([\s\S]*?)<\/skill>/g)) {
    const body = block[1] ?? "";
    const idMatch = /<id>([\s\S]*?)<\/id>/.exec(body);
    if (!idMatch) continue;
    const id = decodeXmlEntities(idMatch[1] ?? "").trim();
    if (!isValidSkillId(id)) continue;
    const norm = normalizeSkillId(id);
    if (seen.has(norm)) continue;
    const descriptionMatch = /<description>([\s\S]*?)<\/description>/.exec(body);
    const description = descriptionMatch
      ? decodeXmlEntities(descriptionMatch[1] ?? "").replace(/\s+/g, " ").trim()
      : "";
    seen.add(norm);
    out.push({ id, description });
  }
}

function extractNewSkillsDeltaSection(text: string): string | undefined {
  const match = NEW_SKILLS_DELTA_HEADER_RE.exec(text);
  if (!match) return undefined;
  const rest = text.slice(match.index + match[0].length);
  const lines = rest.split(/\r?\n/);
  const kept: string[] = [];
  let inSkillBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inSkillBlock && trimmed === "") {
      if (kept.length > 0) break;
      continue;
    }
    if (!inSkillBlock && !trimmed.startsWith("<skill>")) break;
    kept.push(line);
    if (trimmed.includes("<skill>")) inSkillBlock = true;
    if (trimmed.includes("</skill>")) inSkillBlock = false;
  }
  return kept.length > 0 ? kept.join("\n") : undefined;
}

/**
 * Extracts skill entries advertised by OpenCode `core/skill-guidance` system instructions
 * and mid-session `New skills are available in addition to those previously listed:` system messages.
 *
 * @param system - OpenCode `input.system` value, an array of `SystemPart` objects.
 * @param messages - Optional OpenCode `input.messages` array scanned for `role === "system"` skill deltas.
 * @returns Deduplicated skill entries in first-occurrence order, or `[]` when none are advertised.
 */
export function extractOpenCodeSkillEntries(system: unknown, messages?: unknown): OpenCodeSkillEntry[] {
  const seen = new Set<string>();
  const out: OpenCodeSkillEntry[] = [];
  if (Array.isArray(system) && system.length > 1) {
    for (const part of system.slice(1) as readonly any[]) {
      const instructions = part?.metadata?.experimental?.instructions;
      if (!Array.isArray(instructions)) continue;
      for (const entry of instructions) {
        if (entry?.key !== "core/skill-guidance" || typeof entry?.text !== "string") continue;
        parseSkillXmlBlocks(entry.text, seen, out);
      }
    }
  }
  if (Array.isArray(messages)) {
    for (const msg of messages as readonly any[]) {
      if (msg?.role !== "system") continue;
      const texts: string[] = [];
      if (typeof msg.content === "string") {
        texts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
        }
      }
      for (const text of texts) {
        const delta = extractNewSkillsDeltaSection(text);
        if (delta) parseSkillXmlBlocks(delta, seen, out);
      }
    }
  }
  return out;
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function tryRealpathKey(p: string): string | undefined {
  try {
    const real = fs.realpathSync(p);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    return undefined;
  }
}

function getOpenCodeSkillRoots(cwd: string, homeDir: string, env: NodeJS.ProcessEnv): string[] {
  const rootKeys = new Set<string>();
  const skillRoots: string[] = [];
  for (const candidate of [
    path.join(cwd, ".opencode", "skills"),
    env.OPENCODE_CONFIG_DIR ? path.join(env.OPENCODE_CONFIG_DIR, "skills") : undefined,
    env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, "opencode", "skills") : undefined,
    path.join(homeDir, ".config", "opencode", "skills"),
  ]) {
    if (!candidate) continue;
    const key = normalizePathKey(candidate);
    if (rootKeys.has(key)) continue;
    rootKeys.add(key);
    skillRoots.push(candidate);
  }
  return skillRoots;
}

function collectNativeSkillPaths(root: string, into: Map<string, string>): void {
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const key = normalizeSkillId(name);
    if (into.has(key)) continue;
    const candidate = path.join(root, name, "SKILL.md");
    try {
      if (fs.statSync(candidate).isFile()) into.set(key, candidate);
    } catch {
      continue;
    }
  }
}

function readSmallUtf8(filePath: string, maxBytes = MAX_SKILL_CONTENT_BYTES): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    const buf = fs.readFileSync(filePath);
    if (buf.includes(0)) return undefined;
    return buf.toString("utf8");
  } catch {
    return undefined;
  }
}

function normalizeComparableMarkdown(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const stripped = normalized.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
  return stripped;
}

function isIdenticalToNativeSkill(skill: ResolvedOpenCodeSkill, nativePath: string): boolean {
  if (skill.content === undefined && skill.path) {
    const openCodeReal = tryRealpathKey(skill.path);
    const nativeReal = tryRealpathKey(nativePath);
    if (openCodeReal && nativeReal && openCodeReal === nativeReal) return true;
  }
  const nativeText = readSmallUtf8(nativePath);
  if (nativeText === undefined) return false;
  const openCodeText = skill.content ?? (skill.path ? readSmallUtf8(skill.path) : undefined);
  if (openCodeText === undefined) return false;
  return normalizeComparableMarkdown(openCodeText) === normalizeComparableMarkdown(nativeText);
}

function extractSkillListItems(raw: unknown): readonly any[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)) {
    return (raw as { data: readonly any[] }).data;
  }
  return [];
}

function parseCatalogSkill(item: unknown): ResolvedOpenCodeSkill | undefined {
  if (!item || typeof item !== "object") return undefined;
  const record = item as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!isValidSkillId(id)) return undefined;
  const skillPath = typeof record.path === "string" && record.path.trim() ? record.path.trim() : undefined;
  const content = typeof record.content === "string" ? record.content : undefined;
  if (content === undefined && !(skillPath && isExistingFile(skillPath))) return undefined;
  const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : undefined;
  const description = typeof record.description === "string" ? record.description.replace(/\s+/g, " ").trim() : "";
  const autoinvoke = typeof record.autoinvoke === "boolean" ? record.autoinvoke : undefined;
  return {
    id,
    ...(name ? { name } : {}),
    description,
    ...(autoinvoke !== undefined ? { autoinvoke } : {}),
    ...(skillPath ? { path: skillPath } : {}),
    ...(content !== undefined ? { content } : {}),
  };
}

/** Returns true when `ctx.skill.list()` contains at least one loadable `autoinvoke: false` OpenCode skill. */
export async function hasManualOpenCodeSkills(cwd: string, skillApi?: OpenCodeSkillApi): Promise<boolean> {
  if (typeof skillApi?.list !== "function") return false;
  try {
    const raw = await Promise.resolve(skillApi.list({ location: { directory: cwd } }));
    for (const item of extractSkillListItems(raw)) {
      const parsed = parseCatalogSkill(item);
      if (parsed?.autoinvoke === false) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Resolves session-advertised OpenCode skills against `ctx.skill.list()`, with an on-disk fallback.
 *
 * Preserves OpenCode's per-session/per-agent filtering by starting from `entries` advertised in `core/skill-guidance`.
 */
export async function resolveOpenCodeSkills(
  entries: readonly OpenCodeSkillEntry[],
  cwd: string,
  options?: {
    readonly skillApi?: OpenCodeSkillApi;
    readonly homeDir?: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<ResolvedOpenCodeSkill[]> {
  if (entries.length === 0) return [];
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;

  const catalogById = new Map<string, any>();
  const catalogByName = new Map<string, any>();
  if (typeof options?.skillApi?.list === "function") {
    try {
      const raw = await Promise.resolve(options.skillApi.list({ location: { directory: cwd } }));
      const items = extractSkillListItems(raw);
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const id = typeof item.id === "string" ? item.id.trim() : "";
        if (id && !catalogById.has(normalizeSkillId(id))) catalogById.set(normalizeSkillId(id), item);
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (name && !catalogByName.has(normalizeSkillId(name))) catalogByName.set(normalizeSkillId(name), item);
      }
    } catch {
      // Fall back to on-disk OpenCode skill roots when ctx.skill.list is unavailable.
    }
  }

  const skillRoots = getOpenCodeSkillRoots(cwd, homeDir, env);
  const resolved: ResolvedOpenCodeSkill[] = [];
  for (const entry of entries) {
    const norm = normalizeSkillId(entry.id);
    const info = catalogById.get(norm) ?? catalogByName.get(norm);
    if (info) {
      const skillPath = typeof info.path === "string" && info.path.trim() ? info.path.trim() : undefined;
      const content = typeof info.content === "string" ? info.content : undefined;
      const name = typeof info.name === "string" && info.name.trim() ? info.name.trim() : undefined;
      const description =
        entry.description || (typeof info.description === "string" ? info.description.replace(/\s+/g, " ").trim() : "");
      if (content !== undefined || (skillPath && isExistingFile(skillPath))) {
        resolved.push({
          id: entry.id,
          ...(name ? { name } : {}),
          description,
          ...(skillPath ? { path: skillPath } : {}),
          ...(content !== undefined ? { content } : {}),
        });
        continue;
      }
    }

    let fallbackPath: string | undefined;
    for (const root of skillRoots) {
      const candidate = path.resolve(root, entry.id, "SKILL.md");
      if (!isPathInsideRoot(path.resolve(root), candidate)) continue;
      if (isExistingFile(candidate)) {
        fallbackPath = candidate;
        break;
      }
    }
    if (!fallbackPath) continue;
    resolved.push({ id: entry.id, description: entry.description, path: fallbackPath });
  }
  return resolved;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Builds the prompt instruction block telling Antigravity to prefer OpenCode skills.
 *
 * OpenCode-only skills and OpenCode skills that differ from Antigravity's native copy are listed with
 * descriptions. Identical mirrored skills are grouped into one compact ID line to save prompt tokens
 * while keeping `opencode-skill` preferred.
 */
export function buildOpenCodeSkillsInstructionBlock(
  skills: readonly (OpenCodeSkillEntry | ResolvedOpenCodeSkill)[],
  cwd: string,
  options?: {
    readonly useMcp?: boolean;
    readonly homeDir?: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): string | undefined {
  if (skills.length === 0) return undefined;
  const useMcp = options?.useMcp !== false;
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;

  const nativePaths = new Map<string, string>();
  for (const nativeRoot of [
    path.join(cwd, ".gemini", "skills"),
    path.join(cwd, ".agents", "skills"),
    path.join(homeDir, ".gemini", "config", "skills"),
    path.join(homeDir, ".gemini", "skills"),
  ]) {
    collectNativeSkillPaths(nativeRoot, nativePaths);
  }

  const skillRoots = getOpenCodeSkillRoots(cwd, homeDir, env);
  const detailedLines: string[] = [];
  const mirroredIds: string[] = [];

  for (const raw of skills) {
    if ("autoinvoke" in raw && raw.autoinvoke === false) continue;
    const hasResolvedFields = "path" in raw || "content" in raw;
    let skill: ResolvedOpenCodeSkill = hasResolvedFields ? (raw as ResolvedOpenCodeSkill) : { id: raw.id, description: raw.description };
    if (!skill.path && skill.content === undefined) {
      for (const root of skillRoots) {
        const candidate = path.resolve(root, skill.id, "SKILL.md");
        if (!isPathInsideRoot(path.resolve(root), candidate)) continue;
        if (isExistingFile(candidate)) {
          skill = { ...skill, path: candidate };
          break;
        }
      }
    }
    if (!useMcp && !skill.path) continue;
    if (useMcp && !skill.path && skill.content === undefined) continue;

    const nativePath = nativePaths.get(normalizeSkillId(skill.id));
    if (nativePath && isIdenticalToNativeSkill(skill, nativePath)) {
      if (useMcp) mirroredIds.push(skill.id);
      continue;
    }

    const description = skill.description.replace(/\s+/g, " ").trim();
    const trimmed =
      description.length > SKILL_DESCRIPTION_MAX_CHARS
        ? `${description.slice(0, SKILL_DESCRIPTION_MAX_CHARS)}...`
        : description;
    const overrideTag = nativePath ? " (overrides native)" : "";
    if (useMcp) {
      detailedLines.push(trimmed ? `- ${skill.id}${overrideTag}: ${trimmed}` : `- ${skill.id}${overrideTag}`);
    } else if (skill.path) {
      detailedLines.push(
        trimmed
          ? `- ${skill.id}${overrideTag}: ${trimmed} (path: ${skill.path})`
          : `- ${skill.id}${overrideTag} (path: ${skill.path})`,
      );
    }
  }

  if (detailedLines.length === 0 && mirroredIds.length === 0) return undefined;

  const header = useMcp ? OPEN_CODE_SKILLS_MCP_HEADER : OPEN_CODE_SKILLS_READ_HEADER;
  const omittedLine = useMcp ? OPEN_CODE_SKILLS_OMITTED : OPEN_CODE_SKILLS_READ_OMITTED;
  const mirroredLine =
    mirroredIds.length > 0 ? `Mirrored OpenCode skills (load via opencode-skill "load" tool): ${mirroredIds.join(", ")}` : undefined;

  const allLines = [...detailedLines, ...(mirroredLine ? [mirroredLine] : [])];
  const fullText = [header, ...allLines].join("\n");
  if (fullText.length <= OPEN_CODE_SKILLS_MAX_CHARS) return fullText;

  const selected: string[] = [];
  let used = header.length;
  for (const line of detailedLines) {
    if (used + 1 + line.length + 1 + omittedLine.length > OPEN_CODE_SKILLS_MAX_CHARS) break;
    selected.push(line);
    used += 1 + line.length;
  }
  if (mirroredLine && selected.length === detailedLines.length) {
    const remaining = OPEN_CODE_SKILLS_MAX_CHARS - used - 1 - omittedLine.length - 1;
    if (remaining > 80) {
      const prefix = `Mirrored OpenCode skills (load via opencode-skill "load" tool): `;
      if (remaining > prefix.length + 16) {
        let line = prefix;
        for (let i = 0; i < mirroredIds.length; i++) {
          const piece = i === 0 ? mirroredIds[i] : `, ${mirroredIds[i]}`;
          if (line.length + piece.length > remaining) break;
          line += piece;
        }
        if (line.length > prefix.length) selected.push(line);
      }
    }
  }
  if (selected.length === 0) return [header, omittedLine].join("\n");
  return [header, ...selected, omittedLine].join("\n");
}

function capUtf8Output(text: string, maxBytes = MAX_SKILL_CONTENT_BYTES): { readonly text: string; readonly truncated: boolean } {
  const full = Buffer.from(text, "utf8");
  if (full.byteLength <= maxBytes) return { text, truncated: false };
  const marker = "\n... [truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    return { text: Buffer.from(marker, "utf8").subarray(0, maxBytes).toString("utf8"), truncated: true };
  }
  const prefix = full.subarray(0, maxBytes - markerBytes).toString("utf8");
  return { text: `${prefix}${marker}`, truncated: true };
}

function resolveSkillDirectory(skill: ResolvedOpenCodeSkill): string | undefined {
  if (!skill.path) return undefined;
  try {
    const stat = fs.statSync(skill.path);
    const dir = stat.isDirectory() ? skill.path : path.dirname(skill.path);
    return fs.realpathSync(dir);
  } catch {
    return undefined;
  }
}

function listCompanionFiles(realDir: string): { readonly files: string[]; readonly truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  const visitedDirs = new Set<string>([normalizePathKey(realDir)]);

  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (truncated || depth > MAX_COMPANION_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (depth === 0 && entry.name.toLowerCase() === "skill.md") continue;
      if (isSensitiveRelativePath(rel, { blockGitDir: true, blockColonSegments: true })) continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let realTarget: string;
        let stat: fs.Stats;
        try {
          realTarget = fs.realpathSync(full);
          stat = fs.statSync(realTarget);
        } catch {
          continue;
        }
        if (!isPathInsideRoot(realDir, realTarget)) continue;
        const realRel = path.relative(realDir, realTarget).replaceAll("\\", "/");
        if (isSensitiveRelativePath(realRel, { blockGitDir: true, blockColonSegments: true })) continue;
        if (stat.isDirectory()) {
          if (SKIPPED_COMPANION_DIRS.has(entry.name.toLowerCase())) continue;
          const dirKey = normalizePathKey(realTarget);
          if (visitedDirs.has(dirKey)) continue;
          visitedDirs.add(dirKey);
          walk(realTarget, rel, depth + 1);
        } else if (stat.isFile()) {
          if (files.length >= MAX_COMPANION_FILES) {
            truncated = true;
            return;
          }
          files.push(rel);
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_COMPANION_DIRS.has(entry.name.toLowerCase())) continue;
        const dirKey = normalizePathKey(full);
        if (visitedDirs.has(dirKey)) continue;
        visitedDirs.add(dirKey);
        walk(full, rel, depth + 1);
      } else if (entry.isFile()) {
        if (files.length >= MAX_COMPANION_FILES) {
          truncated = true;
          return;
        }
        files.push(rel);
      }
    }
  };

  walk(realDir, "", 0);
  return { files, truncated };
}

function readCompanionFile(skill: ResolvedOpenCodeSkill, relativeFile: string): { readonly ok: true; readonly path: string; readonly content: string; readonly truncated: boolean } | { readonly ok: false; readonly error: string } {
  const raw = relativeFile.trim();
  if (!raw || raw.includes("\0")) return { ok: false, error: "Companion file path must be a non-empty relative path." };
  const normalized = raw.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    return { ok: false, error: "Companion file path must be relative to the skill directory." };
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === "..")) {
    return { ok: false, error: "Companion file path must stay inside the skill directory." };
  }
  if (isSensitiveRelativePath(normalized, { blockGitDir: true, blockColonSegments: true })) {
    return { ok: false, error: `Refused to read sensitive path "${relativeFile}".` };
  }
  const realDir = resolveSkillDirectory(skill);
  if (!realDir) {
    return { ok: false, error: `Skill "${skill.id}" has no on-disk directory for companion files.` };
  }
  const candidate = path.resolve(realDir, ...segments);
  if (!isPathInsideRoot(realDir, candidate)) {
    return { ok: false, error: "Companion file path escapes the skill directory." };
  }
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return { ok: false, error: `Companion file "${relativeFile}" was not found in skill "${skill.id}".` };
  }
  if (!isPathInsideRoot(realDir, realCandidate)) {
    return { ok: false, error: "Companion file symlink target escapes the skill directory." };
  }
  const realRel = path.relative(realDir, realCandidate).replaceAll("\\", "/");
  if (isSensitiveRelativePath(realRel, { blockGitDir: true, blockColonSegments: true })) {
    return { ok: false, error: `Refused to read sensitive path "${relativeFile}".` };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realCandidate);
  } catch {
    return { ok: false, error: `Companion file "${relativeFile}" could not be read.` };
  }
  if (!stat.isFile()) {
    return { ok: false, error: `Companion path "${relativeFile}" is not a file.` };
  }
  if (stat.size > MAX_SKILL_CONTENT_BYTES) {
    return { ok: false, error: `Companion file "${relativeFile}" exceeds the ${MAX_SKILL_CONTENT_BYTES}-byte limit.` };
  }
  let buf: Buffer;
  try {
    buf = fs.readFileSync(realCandidate);
  } catch {
    return { ok: false, error: `Failed to read companion file "${relativeFile}".` };
  }
  if (buf.includes(0)) {
    return { ok: false, error: `Companion file "${relativeFile}" appears to be binary.` };
  }
  const scrubbed = scrubSecrets(buf.toString("utf8"));
  const capped = capUtf8Output(scrubbed);
  return { ok: true, path: realRel, content: capped.text, truncated: capped.truncated };
}

function readSkillBody(skill: ResolvedOpenCodeSkill): { readonly ok: true; readonly content: string; readonly truncated: boolean; readonly baseDir?: string } | { readonly ok: false; readonly error: string } {
  const baseDir = resolveSkillDirectory(skill);
  let rawContent = skill.content;
  if (rawContent === undefined && skill.path) {
    try {
      const stat = fs.statSync(skill.path);
      if (!stat.isFile()) return { ok: false, error: `Skill "${skill.id}" path is not a readable file.` };
      if (stat.size > MAX_SKILL_CONTENT_BYTES) {
        return { ok: false, error: `Skill "${skill.id}" exceeds the ${MAX_SKILL_CONTENT_BYTES}-byte limit.` };
      }
      const buf = fs.readFileSync(skill.path);
      if (buf.includes(0)) return { ok: false, error: `Skill "${skill.id}" appears to be binary.` };
      rawContent = buf.toString("utf8");
    } catch {
      return { ok: false, error: `Failed to read skill "${skill.id}" from disk.` };
    }
  }
  if (rawContent === undefined) {
    return { ok: false, error: `Skill "${skill.id}" has no readable content.` };
  }
  const scrubbed = scrubSecrets(rawContent);
  const capped = capUtf8Output(scrubbed);
  return { ok: true, content: capped.text, truncated: capped.truncated, ...(baseDir ? { baseDir } : {}) };
}

interface SkillSessionCapability extends McpSessionCapability {
  cwd: string;
}

/** Serves the read-only loopback HTTP MCP server (`opencode-skill`) exposing session-scoped OpenCode skills. */
export class SkillBridgeHost {
  readonly isEnabled: boolean;
  private readonly httpServer: LoopbackMcpHttpServer<SkillSessionCapability>;
  private readonly skillApi?: OpenCodeSkillApi;
  private readonly permission?: OpenCodeSkillPermissionApi;
  private readonly getSessionAgent?: (sessionID: string) => string | undefined;

  constructor(
    private readonly getSessionSkills: (sessionID: string, cwd: string) => Promise<readonly ResolvedOpenCodeSkill[]> | readonly ResolvedOpenCodeSkill[],
    options?: {
      readonly enabled?: boolean;
      readonly skillApi?: OpenCodeSkillApi;
      readonly permission?: OpenCodeSkillPermissionApi;
      readonly getSessionAgent?: (sessionID: string) => string | undefined;
    },
  ) {
    this.isEnabled = options?.enabled !== false;
    this.skillApi = options?.skillApi;
    this.permission = options?.permission;
    this.getSessionAgent = options?.getSessionAgent;
    this.httpServer = new LoopbackMcpHttpServer<SkillSessionCapability>({
      label: SKILL_MCP_SERVER_NAME,
      maxBodyBytes: 256 * 1024,
      formatError: (err) => scrubSecrets(err instanceof Error ? err.message : String(err)),
      onRpc: (cap, message, signal) => this.handleRpc(cap, message, signal),
    });
  }

  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.isEnabled || this.httpServer.disposed) return undefined;
    try {
      await this.httpServer.ensureStarted();
    } catch (err) {
      if (this.httpServer.disposed) return undefined;
      throw err;
    }
    if (this.httpServer.disposed) return undefined;
    const existing = this.httpServer.capabilities.get(sessionID);
    const token = existing?.token ?? crypto.randomBytes(32).toString("hex");
    this.httpServer.capabilities.set(sessionID, {
      sessionID,
      cwd,
      token,
      tokenHash: existing?.tokenHash ?? sha256(token),
    });
    return {
      type: "http",
      name: SKILL_MCP_SERVER_NAME,
      url: this.httpServer.urlForSession(sessionID),
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    };
  }

  async revokeSession(sessionID: string): Promise<void> {
    this.httpServer.capabilities.delete(sessionID);
  }

  getStatusInfo(): { readonly enabled: boolean; readonly activeSessions: number } {
    return { enabled: this.isEnabled, activeSessions: this.httpServer.capabilities.size };
  }

  async dispose(): Promise<void> {
    await this.httpServer.dispose();
  }

  private async resolveExplicitManualSkill(
    cap: SkillSessionCapability,
    rawId: string,
  ): Promise<{ readonly skill: ResolvedOpenCodeSkill } | { readonly error: string }> {
    const notAvailable = `OpenCode skill "${scrubSecrets(rawId)}" is not available in this session. Call "${SKILL_TOOL_LIST}" to see available skills.`;
    if (!isValidSkillId(rawId) || typeof this.skillApi?.list !== "function") {
      return { error: notAvailable };
    }
    let items: readonly any[];
    try {
      const raw = await Promise.resolve(this.skillApi.list({ location: { directory: cap.cwd } }));
      items = extractSkillListItems(raw);
    } catch {
      return { error: notAvailable };
    }
    const targetNorm = normalizeSkillId(rawId);
    let byId: ResolvedOpenCodeSkill | undefined;
    let byName: ResolvedOpenCodeSkill | undefined;
    for (const item of items) {
      const parsed = parseCatalogSkill(item);
      if (!parsed || parsed.autoinvoke !== false) continue;
      if (!byId && normalizeSkillId(parsed.id) === targetNorm) {
        byId = parsed;
        break;
      }
      if (!byName && parsed.name !== undefined && normalizeSkillId(parsed.name) === targetNorm) {
        byName = parsed;
      }
    }
    const candidate = byId ?? byName;
    if (!candidate) {
      return { error: notAvailable };
    }
    if (typeof this.permission?.assert !== "function") {
      return {
        error: `OpenCode skill "${candidate.id}" cannot be loaded because OpenCode skill permission verification is unavailable in this host.`,
      };
    }
    const agent = this.getSessionAgent?.(cap.sessionID);
    try {
      await this.permission.assert({
        sessionID: cap.sessionID,
        ...(agent !== undefined ? { agent } : {}),
        action: "skill",
        resources: [candidate.id],
        metadata: { tool: SKILL_TOOL_LOAD, autoinvoke: false },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { error: `OpenCode skill "${candidate.id}" was not approved (${detail}).` };
    }
    return { skill: candidate };
  }

  private async handleRpc(cap: SkillSessionCapability, message: any, _signal: AbortSignal): Promise<unknown> {
    const method = String(message.method);
    const params = message.params ?? {};
    const base = await dispatchBaseMcpMethod({
      serverName: SKILL_MCP_SERVER_NAME,
      version: SERVER_VERSION,
      method,
      params,
      getInstructions: () =>
        "Read-only OpenCode skill loader. Prefer OpenCode skills over Antigravity's native skill catalog by calling load({ id }) for any matching OpenCode skill, or load({ id, file }) for companion files inside a skill directory.",
    });
    if (base !== undefined) return base;

    if (method === "tools/list") {
      return {
        tools: [
          {
            name: SKILL_TOOL_LOAD,
            description:
              "Load an OpenCode skill by ID (authoritative over native Antigravity duplicates), or read a relative companion file inside the skill directory.",
            inputSchema: {
              type: "object",
              properties: {
                id: { type: "string", description: "OpenCode skill ID to load." },
                file: {
                  type: "string",
                  description: "Optional relative path to a companion file inside the skill directory (for example references/guide.md).",
                },
              },
              required: ["id"],
              additionalProperties: false,
            },
          },
          {
            name: SKILL_TOOL_LIST,
            description: "List all OpenCode skills available in this session.",
            inputSchema: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
          },
        ],
      };
    }

    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      const args = params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
      const allSkills = await Promise.resolve(this.getSessionSkills(cap.sessionID, cap.cwd));
      const skills = allSkills.filter((s) => s.autoinvoke !== false);

      if (toolName === SKILL_TOOL_LIST) {
        const items = skills.map((s) => ({
          id: s.id,
          ...(s.name && s.name !== s.id ? { name: s.name } : {}),
          description: scrubSecrets(s.description),
          hasDirectory: Boolean(resolveSkillDirectory(s)),
        }));
        return {
          content: [{ type: "text", text: JSON.stringify({ skills: items }, null, 2) }],
        };
      }

      if (toolName === SKILL_TOOL_LOAD) {
        const rawId = typeof args.id === "string" ? args.id.trim() : "";
        if (!rawId) {
          return {
            isError: true,
            content: [{ type: "text", text: "Missing required string parameter \"id\"." }],
          };
        }
        if (args.file !== undefined && (typeof args.file !== "string" || !args.file.trim())) {
          return {
            isError: true,
            content: [{ type: "text", text: "Parameter \"file\" must be a non-empty relative path string." }],
          };
        }
        const targetNorm = normalizeSkillId(rawId);
        let skill = skills.find(
          (s) => normalizeSkillId(s.id) === targetNorm || (s.name !== undefined && normalizeSkillId(s.name) === targetNorm),
        );
        if (!skill) {
          const fallback = await this.resolveExplicitManualSkill(cap, rawId);
          if ("error" in fallback) {
            return {
              isError: true,
              content: [{ type: "text", text: scrubSecrets(fallback.error) }],
            };
          }
          skill = fallback.skill;
        }

        if (typeof args.file === "string") {
          const read = readCompanionFile(skill, args.file);
          if ("error" in read) {
            return { isError: true, content: [{ type: "text", text: scrubSecrets(read.error) }] };
          }
          const header = `<skill_file skill="${skill.id}" path="${read.path}">`;
          return {
            content: [{ type: "text", text: `${header}\n${read.content}\n</skill_file>` }],
          };
        }

        const loaded = readSkillBody(skill);
        if ("error" in loaded) {
          return { isError: true, content: [{ type: "text", text: scrubSecrets(loaded.error) }] };
        }
        const companionListing = loaded.baseDir ? listCompanionFiles(loaded.baseDir) : undefined;
        const metaLines = [
          `<skill_content id="${skill.id}">`,
          ...(loaded.baseDir
            ? [
                `Base directory for this skill: ${loaded.baseDir}`,
                `To read companion files inside this skill directory, call opencode-skill "${SKILL_TOOL_LOAD}" with { "id": "${skill.id}", "file": "<relative-path>" }.`,
              ]
            : []),
        ];
        const fileBlock =
          companionListing && companionListing.files.length > 0
            ? [
                ...(companionListing.truncated
                  ? [`Note: companion file list sampled (first ${MAX_COMPANION_FILES} files).`]
                  : []),
                "<skill_files>",
                ...companionListing.files.map((f) => `<file>${f}</file>`),
                "</skill_files>",
              ].join("\n")
            : undefined;
        const bodyWithFiles = fileBlock ? `${loaded.content}\n\n${fileBlock}` : loaded.content;
        return {
          content: [{ type: "text", text: `${metaLines.join("\n")}\n\n${bodyWithFiles}\n</skill_content>` }],
        };
      }

      throw new RpcError(-32601, `Unknown tool: ${toolName}`);
    }

    throw new RpcError(-32601, `Method not found: ${method}`);
  }
}
