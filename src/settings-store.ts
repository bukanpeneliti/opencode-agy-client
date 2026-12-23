import { isKnownAcpAuthMethod } from "./binary.js";
import { AUTH_METHODS } from "./rpc.js";
import { buildForwardedMcpServers, getRootMcpNamespace, isReservedOrBuiltinMcpName, isSafeMcpIdentifier, resolveCodeModeMcpTargets, type CodeModeOptions, type McpForwardOptions } from "./code-mode-config.js";
import { isValidQuotaBridgePort, isValidQuotaBridgeToken, QUOTA_BRIDGE_PORT_ENV, QUOTA_BRIDGE_TOKEN_ENV } from "./quota-bridge.js";
import type {
  AgyAuthMethodSetting,
  AgyAvailableMcpServer,
  AgyAvailableMcpServerStatus,
  AgyEffectiveSettings,
  AgyGuiQuotaPillSetting,
  AgyQuotaBridgePortInfo,
  AgyQuotaBridgeTokenInfo,
  AgyQuotaIndicatorSetting,
  AgyResetSettingsInput,
  AgySettingsErrorCode,
  AgySettingsOverrides,
  AgySettingsSection,
  AgyUpdateSettingsInput,
} from "./rpc.js";
import { QUOTA_BRIDGE_TOKEN_MIN_LENGTH } from "./rpc-events.js";

export const SETTINGS_STORAGE_KEY = "opencode-agy-client:settings:v1";
export const SETTINGS_MIGRATED_STORAGE_KEY = "opencode-agy-client:settings-migrated:v1";

const INTERNAL_MCP_SERVER_NAMES = new Set(["code", "opencode", "opencode-code-mode", "opencode-skill", "opencode-subagent", "opencode-delegate", "opencode-worktree"]);
const MCP_STATUS_VALUES = new Set<AgyAvailableMcpServerStatus>(["connected", "pending", "disabled", "failed", "needs_auth"]);

type SettingFieldKind = "boolean" | "quotaIndicator" | "guiQuotaPill" | "stringList" | "authMethod" | "port";
interface SettingFieldSpec {
  readonly key: string;
  readonly section: AgySettingsSection;
  readonly field?: string;
  readonly kind: SettingFieldKind;
  readonly requiresRefresh?: boolean;
}

const SETTING_FIELDS: readonly SettingFieldSpec[] = [
  { key: "tui.quotaIndicator", section: "tui", field: "quotaIndicator", kind: "quotaIndicator" },
  { key: "tui.sidebar", section: "tui", field: "sidebar", kind: "boolean" },
  { key: "tui.commands", section: "tui", field: "commands", kind: "boolean" },
  { key: "gui.quotaPill", section: "gui", field: "quotaPill", kind: "guiQuotaPill" },
  { key: "gui.commands", section: "gui", field: "commands", kind: "boolean" },
  { key: "updates.autoCheck", section: "updates", field: "autoCheck", kind: "boolean" },
  { key: "codeMode.enabled", section: "codeMode", field: "enabled", kind: "boolean", requiresRefresh: true },
  { key: "codeMode.mcpAllow", section: "codeMode", field: "mcpAllow", kind: "stringList", requiresRefresh: true },
  { key: "codeMode.mcpDeny", section: "codeMode", field: "mcpDeny", kind: "stringList", requiresRefresh: true },
  { key: "skills", section: "skills", kind: "boolean", requiresRefresh: true },
  { key: "worktrees", section: "worktrees", kind: "boolean", requiresRefresh: true },
  { key: "quotaBridge.enabled", section: "quotaBridge", field: "enabled", kind: "boolean" },
  { key: "quotaBridge.port", section: "quotaBridge", field: "port", kind: "port" },
  { key: "authMethod", section: "authMethod", kind: "authMethod", requiresRefresh: true },
  { key: "mcpForward.enabled", section: "mcpForward", field: "enabled", kind: "boolean", requiresRefresh: true },
  { key: "mcpForward.allow", section: "mcpForward", field: "allow", kind: "stringList", requiresRefresh: true },
  { key: "mcpForward.deny", section: "mcpForward", field: "deny", kind: "stringList", requiresRefresh: true },
];

const VALID_SECTIONS = new Set<AgySettingsSection>(SETTING_FIELDS.map((s) => s.section));
const NESTED_SECTIONS = new Set<AgySettingsSection>(SETTING_FIELDS.filter((s) => s.field).map((s) => s.section));
const FIELD_BY_KEY = new Map(SETTING_FIELDS.map((s) => [s.key, s]));
const FIELDS_BY_SECTION = new Map<AgySettingsSection, SettingFieldSpec[]>();
for (const spec of SETTING_FIELDS) {
  const list = FIELDS_BY_SECTION.get(spec.section) ?? [];
  list.push(spec);
  FIELDS_BY_SECTION.set(spec.section, list);
}

export const REFRESH_REQUIRED_SETTING_KEYS = new Set(SETTING_FIELDS.filter((s) => s.requiresRefresh).map((s) => s.key));

export interface StoredSettingsOverrides {
  tui?: { quotaIndicator?: AgyQuotaIndicatorSetting; sidebar?: boolean; commands?: boolean };
  gui?: { quotaPill?: AgyGuiQuotaPillSetting; commands?: boolean };
  updates?: { autoCheck?: boolean };
  codeMode?: { enabled?: boolean; mcpAllow?: string[]; mcpDeny?: string[] };
  skills?: boolean;
  worktrees?: boolean;
  quotaBridge?: { enabled?: boolean; port?: number; token?: string };
  authMethod?: AgyAuthMethodSetting;
  mcpForward?: { enabled?: boolean; allow?: string[]; deny?: string[] };
}

/** Built-in defaults used whenever `ctx.storage` holds no override for a field. */
export const DEFAULT_EFFECTIVE_SETTINGS: AgyEffectiveSettings = {
  tui: { quotaIndicator: "auto", sidebar: true, commands: true },
  gui: { quotaPill: "auto", commands: true },
  updates: { autoCheck: true },
  codeMode: { enabled: true, mcpAllow: [], mcpDeny: [] },
  skills: true,
  worktrees: true,
  quotaBridge: { enabled: true, port: 0 },
  authMethod: "",
  mcpForward: { enabled: true, allow: [], deny: [] },
};

type Err = { readonly ok: false; readonly code: AgySettingsErrorCode; readonly message: string };
type ValidationResult<T> = { readonly ok: true; readonly value: T } | Err;
export type OverridesMutationResult = { readonly ok: true; readonly next: StoredSettingsOverrides } | Err;

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const err = (code: AgySettingsErrorCode, message: string): Err => ({ ok: false, code, message });
const isQuotaIndicator = (raw: unknown): raw is AgyQuotaIndicatorSetting => raw === "auto" || typeof raw === "boolean";
const normalizeGuiQuotaPillValue = (raw: unknown): AgyGuiQuotaPillSetting | undefined =>
  raw === "auto" || raw === "always" || raw === "off" ? raw : raw === true ? "auto" : raw === false ? "off" : undefined;
const normalizeStoredPort = (raw: unknown): number | undefined => (isValidQuotaBridgePort(raw) && raw >= 1 ? raw : undefined);
const maskSecretToken = (token: string): string => (token.length >= 16 ? `••••••••${token.slice(-4)}` : "••••••••");

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) seen.add(item.trim());
  }
  return [...seen];
}

function normalizeAuthMethodValue(raw: unknown): AgyAuthMethodSetting | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? "" : isKnownAcpAuthMethod(trimmed) ? (trimmed as AgyAuthMethodSetting) : undefined;
}

const SPEC_HANDLERS: Record<SettingFieldKind, { sanitize: (v: unknown) => unknown; error: (k: string) => [AgySettingsErrorCode, string] }> = {
  boolean: { sanitize: (v) => (typeof v === "boolean" ? v : undefined), error: (k) => ["invalid_input", `${k} must be a boolean.`] },
  quotaIndicator: { sanitize: (v) => (isQuotaIndicator(v) ? v : undefined), error: (k) => ["invalid_input", `${k} must be "auto", true, or false.`] },
  guiQuotaPill: { sanitize: normalizeGuiQuotaPillValue, error: (k) => ["invalid_input", `${k} must be "auto", "always", or "off".`] },
  stringList: { sanitize: (v) => (Array.isArray(v) ? normalizeStringList(v) : undefined), error: (k) => ["invalid_input", `${k} must be an array of server names.`] },
  authMethod: { sanitize: normalizeAuthMethodValue, error: () => ["invalid_auth_method", `authMethod must be ${AUTH_METHODS.slice(0, -1).map((method) => `"${method}"`).join(", ")}, or "${AUTH_METHODS[AUTH_METHODS.length - 1]}".`] },
  port: { sanitize: normalizeStoredPort, error: () => ["invalid_port", "Enter a whole number from 1 to 65535, or leave empty for automatic."] },
};

const readSpec = (obj: Record<string, any>, spec: SettingFieldSpec): unknown =>
  !spec.field ? obj[spec.section] : isPlainRecord(obj[spec.section]) ? obj[spec.section][spec.field] : undefined;

function writeSpec(obj: Record<string, any>, spec: SettingFieldSpec, value: unknown): void {
  if (!spec.field) obj[spec.section] = value;
  else {
    if (!isPlainRecord(obj[spec.section])) obj[spec.section] = {};
    obj[spec.section][spec.field] = value;
  }
}

const cloneSpec = (spec: SettingFieldSpec, value: unknown): unknown => (spec.kind === "stringList" && Array.isArray(value) ? [...value] : value);

function validatePatchSpec(spec: SettingFieldSpec, raw: unknown): ValidationResult<unknown> {
  const h = SPEC_HANDLERS[spec.kind];
  const value = h.sanitize(raw);
  return value !== undefined ? { ok: true, value } : err(...h.error(spec.key));
}

function copyOverrides(raw: unknown, sanitize: boolean): Record<string, any> {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, any> = {};
  for (const spec of SETTING_FIELDS) {
    const val = readSpec(raw, spec);
    const next = sanitize ? SPEC_HANDLERS[spec.kind].sanitize(val) : val;
    if (next !== undefined) writeSpec(out, spec, cloneSpec(spec, next));
  }
  return out;
}

export function sanitizeStoredOverrides(raw: unknown): StoredSettingsOverrides {
  const out = copyOverrides(raw, true);
  if (isPlainRecord(raw) && isPlainRecord(raw.quotaBridge) && isValidQuotaBridgeToken(raw.quotaBridge.token)) {
    (out.quotaBridge ??= {}).token = raw.quotaBridge.token;
  }
  return out as StoredSettingsOverrides;
}

export function pruneEmptyOverrides(overrides: StoredSettingsOverrides): StoredSettingsOverrides {
  const next = copyOverrides(overrides, false);
  if (overrides.quotaBridge?.token !== undefined) (next.quotaBridge ??= {}).token = overrides.quotaBridge.token;
  return next as StoredSettingsOverrides;
}

export const areStoredOverridesEqual = (a: StoredSettingsOverrides, b: StoredSettingsOverrides): boolean =>
  JSON.stringify(pruneEmptyOverrides(a)) === JSON.stringify(pruneEmptyOverrides(b));

export function toPublicOverrides(overrides: StoredSettingsOverrides): AgySettingsOverrides {
  const out = copyOverrides(overrides, false);
  if (isValidQuotaBridgeToken(overrides.quotaBridge?.token)) (out.quotaBridge ??= {}).hasTokenOverride = true;
  return out as AgySettingsOverrides;
}

export function mergeEffectiveSettings(overrides: StoredSettingsOverrides, externalEnvPort?: number): AgyEffectiveSettings {
  const merged: Record<string, any> = {};
  for (const spec of SETTING_FIELDS) {
    const val = readSpec(overrides as Record<string, any>, spec);
    writeSpec(merged, spec, cloneSpec(spec, val !== undefined ? val : readSpec(DEFAULT_EFFECTIVE_SETTINGS as unknown as Record<string, any>, spec)));
  }
  merged.quotaBridge = { ...(isPlainRecord(merged.quotaBridge) ? merged.quotaBridge : {}), port: resolveQuotaBridgePortState(overrides, externalEnvPort).effectivePort };
  return merged as AgyEffectiveSettings;
}

function cloneSection(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = Array.isArray(v) ? [...v] : v;
  return out;
}

export const hasLegacyPluginOptions = (rawOpts: unknown): boolean => isPlainRecord(rawOpts) && Object.keys(rawOpts).length > 0;

/**
 * Converts `opencode.json(c)` plugin options into stored overrides, keeping only values that
 * differ from built-in defaults and recording warnings for invalid quota bridge settings.
 */
export function importLegacyPluginOptions(rawOpts: unknown): { readonly imported: StoredSettingsOverrides; readonly warnings: string[] } {
  const warnings: string[] = [];
  const imported: Record<string, any> = {};
  if (!isPlainRecord(rawOpts)) return { imported, warnings };

  const falseOnly = (v: unknown) => (v === false ? false : undefined);
  const nonEmptyList = (v: unknown) => {
    const list = normalizeStringList(v);
    return list.length > 0 ? list : undefined;
  };
  const importGroup = (
    section: string,
    allOff: Record<string, unknown>,
    fields: ReadonlyArray<readonly [string, (v: unknown) => unknown]>,
  ) => {
    const raw = rawOpts[section];
    if (raw === false) { imported[section] = allOff; return; }
    if (!isPlainRecord(raw)) return;
    const out: Record<string, unknown> = raw.enabled === false ? { ...allOff } : {};
    for (const [k, pick] of fields) {
      const val = pick(raw[k]);
      if (val !== undefined) out[k] = val;
    }
    if (Object.keys(out).length > 0) imported[section] = out;
  };

  importGroup("tui", { quotaIndicator: false, sidebar: false, commands: false }, [["quotaIndicator", (v) => (typeof v === "boolean" ? v : undefined)], ["sidebar", falseOnly], ["commands", falseOnly]]);
  importGroup("gui", { quotaPill: "off", commands: false }, [["quotaPill", (v) => (v === false || v === "off" ? "off" : v === "always" ? "always" : undefined)], ["commands", falseOnly]]);
  importGroup("updates", { autoCheck: false }, [["autoCheck", falseOnly]]);
  importGroup("codeMode", { enabled: false }, [["enabled", falseOnly], ["mcpAllow", nonEmptyList], ["mcpDeny", nonEmptyList]]);
  importGroup("mcpForward", { enabled: false }, [["enabled", falseOnly], ["allow", nonEmptyList], ["deny", nonEmptyList]]);
  if (rawOpts.skills === false) imported.skills = false;
  if (rawOpts.worktrees === false) imported.worktrees = false;
  const authMethod = normalizeAuthMethodValue(rawOpts.authMethod);
  if (authMethod) imported.authMethod = authMethod;

  if (isPlainRecord(rawOpts.quotaBridge)) {
    const rawQb = rawOpts.quotaBridge;
    const qb: NonNullable<StoredSettingsOverrides["quotaBridge"]> = {};
    if (rawQb.enabled === false) qb.enabled = false;
    if (rawQb.port !== undefined) {
      const validPort = normalizeStoredPort(rawQb.port);
      if (validPort !== undefined) qb.port = validPort;
      else if (rawQb.port !== 0) warnings.push("Invalid quotaBridge.port in opencode.json(c); it was not imported.");
    }
    if (rawQb.token !== undefined) {
      if (isValidQuotaBridgeToken(rawQb.token)) qb.token = rawQb.token;
      else warnings.push("Invalid quotaBridge.token in opencode.json(c); it was not imported.");
    }
    if (Object.keys(qb).length > 0) imported.quotaBridge = qb;
  }

  return { imported: pruneEmptyOverrides(imported as StoredSettingsOverrides), warnings };
}

/** Merges imported `opencode.json(c)` options underneath existing stored overrides so stored values win. */
export function mergeImportedOverrides(existing: StoredSettingsOverrides, imported: StoredSettingsOverrides): StoredSettingsOverrides {
  const out: Record<string, any> = {};
  for (const section of new Set([...Object.keys(imported), ...Object.keys(existing)])) {
    const imp = (imported as Record<string, any>)[section];
    const cur = (existing as Record<string, any>)[section];
    if (isPlainRecord(imp) || isPlainRecord(cur)) {
      const merged = { ...(isPlainRecord(imp) ? (cloneSection(imp) as Record<string, unknown>) : {}), ...(isPlainRecord(cur) ? (cloneSection(cur) as Record<string, unknown>) : {}) };
      if (Object.keys(merged).length > 0) out[section] = merged;
    } else if (cur !== undefined || imp !== undefined) {
      out[section] = cloneSection(cur !== undefined ? cur : imp);
    }
  }
  return pruneEmptyOverrides(out as StoredSettingsOverrides);
}

const SETTING_FIELD_ORDER = new Map(SETTING_FIELDS.map((spec, index) => [spec.key, index]));

export function diffEffectiveSettings(
  prev: AgyEffectiveSettings,
  next: AgyEffectiveSettings,
  prevToken: string | undefined,
  nextToken: string | undefined,
): string[] {
  const changed: string[] = [];
  for (const spec of SETTING_FIELDS) {
    const a = readSpec(prev as unknown as Record<string, any>, spec);
    const b = readSpec(next as unknown as Record<string, any>, spec);
    const same = spec.kind === "stringList" ? Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]) : a === b;
    if (!same) changed.push(spec.key);
  }
  if (prevToken !== nextToken) {
    const tokenPosition = SETTING_FIELD_ORDER.get("quotaBridge.enabled") ?? changed.length;
    const insertAt = changed.findIndex((key) => (SETTING_FIELD_ORDER.get(key) ?? -1) > tokenPosition);
    changed.splice(insertAt === -1 ? changed.length : insertAt, 0, "quotaBridge.token");
  }
  return changed;
}

export function resolveQuotaBridgeTokenState(
  overrides: StoredSettingsOverrides,
  externalEnvToken: string | undefined,
): { readonly info: AgyQuotaBridgeTokenInfo; readonly effectiveToken?: string } {
  if (externalEnvToken) {
    return { info: { configured: true, source: "env", readOnly: true, masked: maskSecretToken(externalEnvToken) }, effectiveToken: externalEnvToken };
  }
  const stored = overrides.quotaBridge?.token;
  if (isValidQuotaBridgeToken(stored)) {
    return { info: { configured: true, source: "storage", readOnly: false, masked: maskSecretToken(stored) }, effectiveToken: stored };
  }
  return { info: { configured: false, source: "none", readOnly: false }, effectiveToken: undefined };
}

export function resolveQuotaBridgePortState(
  overrides: StoredSettingsOverrides,
  externalEnvPort: number | undefined,
): { readonly info: AgyQuotaBridgePortInfo; readonly effectivePort: number } {
  if (externalEnvPort !== undefined) return { info: { port: externalEnvPort, source: "env", readOnly: true }, effectivePort: externalEnvPort };
  const stored = normalizeStoredPort(overrides.quotaBridge?.port);
  return stored !== undefined ? { info: { port: stored, source: "storage", readOnly: false }, effectivePort: stored } : { info: { port: 0, source: "default", readOnly: false }, effectivePort: 0 };
}

function patchQuotaBridgeSecret(
  next: Record<string, any>,
  raw: unknown,
  locked: boolean,
  lockErr: [AgySettingsErrorCode, string],
  clearCheck: (v: unknown) => boolean,
  validate: (v: unknown) => unknown,
  invalidErr: [AgySettingsErrorCode, string],
  field: "port" | "token",
): Err | undefined {
  if (raw === undefined) return undefined;
  if (locked) return err(...lockErr);
  if (clearCheck(raw)) {
    if (isPlainRecord(next.quotaBridge)) delete next.quotaBridge[field];
    return undefined;
  }
  const valid = validate(raw);
  if (valid === undefined) return err(...invalidErr);
  (next.quotaBridge ??= {})[field] = valid;
  return undefined;
}

export function applyPatchToOverrides(
  current: StoredSettingsOverrides,
  patch: AgyUpdateSettingsInput,
  getExternalEnvQuotaToken: () => string | undefined,
  getExternalEnvQuotaPort?: () => number | undefined,
): OverridesMutationResult {
  if (!isPlainRecord(patch)) return err("invalid_input", "Settings update request must be an object.");
  const next: Record<string, any> = pruneEmptyOverrides(current);

  for (const section of VALID_SECTIONS) {
    const sectionPatch = (patch as Record<string, unknown>)[section];
    if (sectionPatch === undefined) continue;
    const specs = FIELDS_BY_SECTION.get(section) ?? [];

    if (!NESTED_SECTIONS.has(section)) {
      if (!specs[0]) continue;
      const validated = validatePatchSpec(specs[0], sectionPatch);
      if (validated.ok === false) return validated;
      writeSpec(next, specs[0], validated.value);
      continue;
    }

    if (!isPlainRecord(sectionPatch)) return err("invalid_input", `${section} settings must be an object.`);

    if (section === "quotaBridge") {
      const portErr = patchQuotaBridgeSecret(
        next, sectionPatch.port, getExternalEnvQuotaPort?.() !== undefined,
        ["port_env_locked", `Quota bridge port is read-only while ${QUOTA_BRIDGE_PORT_ENV} is set.`],
        (v) => v === null || v === 0, normalizeStoredPort,
        ["invalid_port", "Enter a whole number from 1 to 65535, or leave empty for automatic."], "port",
      );
      if (portErr) return portErr;
      const tokenErr = patchQuotaBridgeSecret(
        next, sectionPatch.token, Boolean(getExternalEnvQuotaToken()),
        ["token_env_locked", `Quota bridge token is read-only while ${QUOTA_BRIDGE_TOKEN_ENV} is set.`],
        (v) => v === null || v === "", (v) => (typeof v === "string" && isValidQuotaBridgeToken(v) ? v : undefined),
        ["invalid_token", `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters with no spaces at the start or end, or empty to clear.`], "token",
      );
      if (tokenErr) return tokenErr;
    }

    for (const spec of specs) {
      if (!spec.field || (section === "quotaBridge" && spec.field === "port")) continue;
      const rawField = sectionPatch[spec.field];
      if (rawField === undefined) continue;
      const validated = validatePatchSpec(spec, rawField);
      if (validated.ok === false) return validated;
      writeSpec(next, spec, validated.value);
    }
  }

  return { ok: true, next: pruneEmptyOverrides(next as StoredSettingsOverrides) };
}

export function applyResetToOverrides(current: StoredSettingsOverrides, input: AgyResetSettingsInput | undefined): OverridesMutationResult {
  if (input !== undefined && !isPlainRecord(input)) return err("invalid_input", "Settings reset request must be an object.");
  const sections = Array.isArray(input?.sections) ? input.sections : [];
  const keys = Array.isArray(input?.keys) ? input.keys : [];
  if (sections.length === 0 && keys.length === 0) return { ok: true, next: {} };

  const next: Record<string, any> = pruneEmptyOverrides(current);
  for (const rawSection of sections) {
    if (typeof rawSection !== "string" || !VALID_SECTIONS.has(rawSection as AgySettingsSection)) {
      return err("invalid_input", `Unknown settings section "${String(rawSection)}".`);
    }
    delete next[rawSection];
  }
  for (const rawKey of keys) {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key) continue;
    if (VALID_SECTIONS.has(key as AgySettingsSection)) { delete next[key]; continue; }
    if (key === "quotaBridge.token") { if (isPlainRecord(next.quotaBridge)) delete next.quotaBridge.token; continue; }
    const spec = FIELD_BY_KEY.get(key);
    if (!spec?.field) return err("invalid_input", `Unknown settings key "${key}".`);
    if (isPlainRecord(next[spec.section])) delete next[spec.section][spec.field];
  }
  return { ok: true, next: pruneEmptyOverrides(next as StoredSettingsOverrides) };
}

function normalizeMcpServerStatus(raw: unknown, configDisabled?: boolean): AgyAvailableMcpServerStatus {
  const statusVal = isPlainRecord(raw) ? raw.status : raw;
  return MCP_STATUS_VALUES.has(statusVal as AgyAvailableMcpServerStatus) ? (statusVal as AgyAvailableMcpServerStatus) : configDisabled ? "disabled" : "unknown";
}

export function buildAvailableMcpServers(
  configEntries: ReadonlyArray<readonly [string, any]>,
  liveListRaw: unknown,
  liveToolNamespaces?: readonly string[],
): AgyAvailableMcpServer[] {
  const liveList = Array.isArray(liveListRaw) ? liveListRaw : isPlainRecord(liveListRaw) && Array.isArray(liveListRaw.data) ? liveListRaw.data : [];
  const statusByName = new Map<string, AgyAvailableMcpServerStatus>();
  for (const item of liveList) {
    const name = isPlainRecord(item) && typeof item.name === "string" ? item.name.trim() : "";
    if (name && !INTERNAL_MCP_SERVER_NAMES.has(name.toLowerCase())) statusByName.set(name, normalizeMcpServerStatus(item.status));
  }
  const configByName = new Map<string, any>();
  for (const [rawName, cfg] of configEntries) {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (name && !INTERNAL_MCP_SERVER_NAMES.has(name.toLowerCase())) configByName.set(name, cfg);
  }
  const liveNamespaceSet = new Set<string>();
  for (const rawNs of liveToolNamespaces ?? []) {
    if (typeof rawNs !== "string") continue;
    const ns = rawNs.trim();
    if (!ns || !isSafeMcpIdentifier(ns) || isReservedOrBuiltinMcpName(ns)) continue;
    const rootNs = getRootMcpNamespace(ns);
    if (!rootNs || !isSafeMcpIdentifier(rootNs) || isReservedOrBuiltinMcpName(rootNs)) continue;
    if (INTERNAL_MCP_SERVER_NAMES.has(rootNs.toLowerCase())) continue;
    liveNamespaceSet.add(rootNs);
  }
  return [...new Set([...configByName.keys(), ...statusByName.keys(), ...liveNamespaceSet])]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const cfg = configByName.get(name);
      const disabled = cfg?.disabled === true ? true : undefined;
      const inLiveNamespaces = liveNamespaceSet.has(name);
      return {
        name,
        type: cfg?.type === "local" ? "local" : cfg?.type === "remote" ? "remote" : "unknown",
        status: statusByName.get(name) ?? (cfg ? normalizeMcpServerStatus(undefined, disabled) : inLiveNamespaces ? "connected" : "unknown"),
        ...(disabled !== undefined ? { disabled } : {}),
        ...(typeof cfg?.codemode === "boolean" ? { codemode: cfg.codemode } : {}),
        codeModeEligible: cfg
          ? resolveCodeModeMcpTargets([[name, cfg]], { enabled: true, mcpAllow: [name], mcpDeny: [] }).length > 0
          : inLiveNamespaces || statusByName.get(name) === "connected",
        forwardEligible: cfg ? buildForwardedMcpServers([[name, cfg]], { enabled: true, allow: [name], deny: [] }).names.length > 0 : false,
      };
    });
}

export const toBridgeCodeModeOptions = (s: AgyEffectiveSettings): CodeModeOptions => ({ enabled: s.codeMode.enabled, mcpAllow: [...s.codeMode.mcpAllow], mcpDeny: [...s.codeMode.mcpDeny] });
export const toBridgeMcpForwardOptions = (s: AgyEffectiveSettings): McpForwardOptions => ({ enabled: s.mcpForward.enabled, allow: [...s.mcpForward.allow], deny: [...s.mcpForward.deny] });

export function createSettingsMutationQueue(): { readonly enqueue: <T>(fn: () => Promise<T>) => Promise<T>; readonly drain: () => Promise<void> } {
  let queue: Promise<void> = Promise.resolve();
  return {
    enqueue: <T>(fn: () => Promise<T>): Promise<T> => {
      const next = queue.then(fn, fn);
      queue = next.then(() => undefined, () => undefined);
      return next;
    },
    drain: () => queue.catch(() => {}),
  };
}
