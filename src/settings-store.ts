import { isKnownAcpAuthMethod, normalizeAcpAuthMethod } from "./binary.js";
import { AUTH_METHODS } from "./rpc.js";
import { buildForwardedMcpServers, getSafeRootMcpNamespace, RESERVED_MCP_NAMES, resolveCodeModeMcpTargets, type CodeModeOptions, type McpForwardOptions } from "./code-mode-config.js";
import { isValidQuotaBridgePort, isValidQuotaBridgeToken, QUOTA_BRIDGE_PORT_ENV, QUOTA_BRIDGE_TOKEN_ENV } from "./quota-bridge.js";
import type {
  AgyAuthMethodSetting,
  AgyAvailableMcpServer,
  AgyAvailableMcpServerStatus,
  AgyEffectiveSettings,
  AgyQuotaBridgePortInfo,
  AgyQuotaBridgeTokenInfo,
  AgyResetSettingsInput,
  AgySettingsErrorCode,
  AgySettingsOverrides,
  AgySettingsSection,
  AgyUpdateSettingsInput,
} from "./rpc.js";
import { QUOTA_BRIDGE_TOKEN_MIN_LENGTH } from "./rpc-events.js";

export const SETTINGS_STORAGE_KEY = "opencode-agy-client:settings:v1";
export const SETTINGS_MIGRATED_STORAGE_KEY = "opencode-agy-client:settings-migrated:v1";

const INTERNAL_MCP_SERVER_NAMES: ReadonlySet<string> = RESERVED_MCP_NAMES;
const MCP_STATUS_VALUES = new Set<AgyAvailableMcpServerStatus>(["connected", "pending", "disabled", "failed", "needs_auth"]);

type SettingFieldKind = "boolean" | "quotaIndicator" | "guiQuotaPill" | "stringList" | "authMethod" | "port" | "token";
interface SettingFieldSpec {
  readonly key: string;
  readonly section: AgySettingsSection;
  readonly field?: string;
  readonly kind: SettingFieldKind;
  readonly requiresRefresh?: boolean;
  readonly secret?: boolean;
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
  { key: "codeMode.mcpAllowlistOnly", section: "codeMode", field: "mcpAllowlistOnly", kind: "boolean", requiresRefresh: true },
  { key: "skills", section: "skills", kind: "boolean", requiresRefresh: true },
  { key: "worktrees", section: "worktrees", kind: "boolean", requiresRefresh: true },
  { key: "quotaBridge.enabled", section: "quotaBridge", field: "enabled", kind: "boolean" },
  { key: "quotaBridge.port", section: "quotaBridge", field: "port", kind: "port" },
  { key: "quotaBridge.token", section: "quotaBridge", field: "token", kind: "token", secret: true },
  { key: "authMethod", section: "authMethod", kind: "authMethod", requiresRefresh: true },
  { key: "mcpForward.enabled", section: "mcpForward", field: "enabled", kind: "boolean", requiresRefresh: true },
  { key: "mcpForward.allow", section: "mcpForward", field: "allow", kind: "stringList", requiresRefresh: true },
  { key: "mcpForward.deny", section: "mcpForward", field: "deny", kind: "stringList", requiresRefresh: true },
];

const VALID_SECTIONS = new Set<AgySettingsSection>(SETTING_FIELDS.map((s) => s.section));
const NESTED_SECTIONS = new Set<AgySettingsSection>(SETTING_FIELDS.filter((s) => s.field).map((s) => s.section));
const FIELD_BY_KEY = new Map(SETTING_FIELDS.map((s) => [s.key, s]));
const FIELDS_BY_SECTION = new Map<AgySettingsSection, SettingFieldSpec[]>();
for (const spec of SETTING_FIELDS) FIELDS_BY_SECTION.set(spec.section, [...(FIELDS_BY_SECTION.get(spec.section) ?? []), spec]);

export const REFRESH_REQUIRED_SETTING_KEYS = new Set(SETTING_FIELDS.filter((s) => s.requiresRefresh).map((s) => s.key));

export type StoredSettingsOverrides = Omit<AgySettingsOverrides, "quotaBridge"> & {
  quotaBridge?: { enabled?: boolean; port?: number; token?: string };
};

/** Built-in defaults used whenever `ctx.storage` holds no override for a field. */
export const DEFAULT_EFFECTIVE_SETTINGS: AgyEffectiveSettings = {
  tui: { quotaIndicator: "auto", sidebar: true, commands: true }, gui: { quotaPill: "auto", commands: true }, updates: { autoCheck: true },
  codeMode: { enabled: true, mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: false }, skills: true, worktrees: true, quotaBridge: { enabled: true, port: 0 }, authMethod: "",
  mcpForward: { enabled: true, allow: [], deny: [] },
};

type Err = { readonly ok: false; readonly code: AgySettingsErrorCode; readonly message: string };
export type OverridesMutationResult = { readonly ok: true; readonly next: StoredSettingsOverrides } | Err;

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const err = (code: AgySettingsErrorCode, message: string): Err => ({ ok: false, code, message });
const normalizeStoredPort = (raw: unknown): number | undefined => (isValidQuotaBridgePort(raw) && raw >= 1 ? raw : undefined);
const maskSecretToken = (token: string): string => (token.length >= 16 ? `••••••••${token.slice(-4)}` : "••••••••");

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim()))];
}

function normalizeAuthMethodValue(raw: unknown): AgyAuthMethodSetting | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = normalizeAcpAuthMethod(raw);
  return normalized === "" ? "" : isKnownAcpAuthMethod(normalized) ? (normalized as AgyAuthMethodSetting) : undefined;
}

const NON_EMPTY_AUTH_METHODS = AUTH_METHODS.filter((method) => method !== "");
const SPEC_HANDLERS: Record<SettingFieldKind, { sanitize: (v: unknown) => unknown; error: (k: string) => [AgySettingsErrorCode, string] }> = {
  boolean: { sanitize: (v) => (typeof v === "boolean" ? v : undefined), error: (k) => ["invalid_input", `${k} must be a boolean.`] },
  quotaIndicator: { sanitize: (v) => (v === "auto" || typeof v === "boolean" ? v : undefined), error: (k) => ["invalid_input", `${k} must be "auto", true, or false.`] },
  guiQuotaPill: { sanitize: (v) => (v === "auto" || v === "always" || v === "off" ? v : v === true ? "auto" : v === false ? "off" : undefined), error: (k) => ["invalid_input", `${k} must be "auto", "always", "off", or a boolean.`] },
  stringList: { sanitize: (v) => (Array.isArray(v) ? normalizeStringList(v) : undefined), error: (k) => ["invalid_input", `${k} must be an array of server names.`] },
  authMethod: { sanitize: normalizeAuthMethodValue, error: () => ["invalid_auth_method", `Sign-in method must be ${NON_EMPTY_AUTH_METHODS.map((method) => `"${method}"`).join(", ")}, or empty to use the saved login.`] },
  port: { sanitize: normalizeStoredPort, error: () => ["invalid_port", "Enter a whole number from 1 to 65535, or leave empty (or 0) for automatic."] },
  token: { sanitize: (v) => (typeof v === "string" && isValidQuotaBridgeToken(v) ? v : undefined), error: () => ["invalid_token", `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters with no leading or trailing whitespace, or empty to clear.`] },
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

function mapOverrides(raw: unknown, transform: (spec: SettingFieldSpec, value: unknown) => unknown, publicOnly = false): Record<string, any> {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, any> = {};
  for (const spec of SETTING_FIELDS) {
    if (publicOnly && spec.secret) continue;
    const next = transform(spec, readSpec(raw, spec));
    if (next !== undefined) writeSpec(out, spec, cloneSpec(spec, next));
  }
  return out;
}

const copyOverrides = (raw: unknown, sanitize: boolean, publicOnly = false): Record<string, any> =>
  mapOverrides(raw, (spec, val) => (sanitize ? SPEC_HANDLERS[spec.kind].sanitize(val) : val), publicOnly);

export const sanitizeStoredOverrides = (raw: unknown): StoredSettingsOverrides => copyOverrides(raw, true) as StoredSettingsOverrides;

export const pruneEmptyOverrides = (overrides: StoredSettingsOverrides): StoredSettingsOverrides => copyOverrides(overrides, false) as StoredSettingsOverrides;

const sameStringList = (a: unknown, b: unknown): boolean => !Array.isArray(a) || !Array.isArray(b) ? a === b : a.length === b.length && a.every((v, i) => v === b[i]);

export function areStoredOverridesEqual(a: StoredSettingsOverrides, b: StoredSettingsOverrides): boolean {
  const left = isPlainRecord(a) ? a : {}, right = isPlainRecord(b) ? b : {};
  for (const spec of SETTING_FIELDS) {
    const lv = readSpec(left, spec), rv = readSpec(right, spec);
    if (spec.kind === "stringList" ? !sameStringList(lv, rv) : lv !== rv) return false;
  }
  return true;
}

export function toPublicOverrides(overrides: StoredSettingsOverrides): AgySettingsOverrides {
  const out = copyOverrides(overrides, false, true);
  if (isValidQuotaBridgeToken(overrides.quotaBridge?.token)) (out.quotaBridge ??= {}).hasTokenOverride = true;
  return out as AgySettingsOverrides;
}

export function mergeEffectiveSettings(overrides: StoredSettingsOverrides, externalEnvPort?: number): AgyEffectiveSettings {
  const merged = mapOverrides(overrides, (spec, val) => val !== undefined ? val : readSpec(DEFAULT_EFFECTIVE_SETTINGS as unknown as Record<string, any>, spec), true);
  merged.quotaBridge = { ...(isPlainRecord(merged.quotaBridge) ? merged.quotaBridge : {}), port: resolveQuotaBridgePortState(overrides, externalEnvPort).effectivePort };
  return merged as AgyEffectiveSettings;
}

const cloneSection = (value: unknown): unknown =>
  isPlainRecord(value) ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]))
    : Array.isArray(value) ? [...value] : value;
const cloneOverrides = (current: StoredSettingsOverrides, deep = false): Record<string, any> => isPlainRecord(current) ? Object.fromEntries(Object.entries(current).map(([k, v]) => [k, deep ? cloneSection(v) : isPlainRecord(v) ? { ...v } : v])) : {};

type LegacyPicker = (value: unknown) => unknown;
const falseOnly = (v: unknown): false | undefined => (v === false ? false : undefined);
const legacyBoolean = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const nonEmptyStringList = (v: unknown): string[] | undefined => { const list = normalizeStringList(v); return list.length > 0 ? list : undefined; };
const LEGACY_IMPORT_GROUPS: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>, ReadonlyArray<readonly [string, LegacyPicker]>]> = [
  ["tui", { quotaIndicator: false, sidebar: false, commands: false }, [["quotaIndicator", legacyBoolean], ["sidebar", falseOnly], ["commands", falseOnly]]],
  ["gui", { quotaPill: "off", commands: false }, [["quotaPill", (v) => (v === false || v === "off" ? "off" : v === "always" ? "always" : undefined)], ["commands", falseOnly]]],
  ["updates", { autoCheck: false }, [["autoCheck", falseOnly]]],
  ["codeMode", { enabled: false }, [["enabled", falseOnly], ["mcpAllow", nonEmptyStringList], ["mcpDeny", nonEmptyStringList]]],
  ["mcpForward", { enabled: false }, [["enabled", falseOnly], ["allow", nonEmptyStringList], ["deny", nonEmptyStringList]]],
];

export const hasLegacyPluginOptions = (rawOpts: unknown): boolean => isPlainRecord(rawOpts) && Object.keys(rawOpts).length > 0;

/**
 * Converts `opencode.json(c)` plugin options into stored overrides, keeping only values that
 * differ from built-in defaults and recording warnings for invalid quota bridge settings.
 */
export function importLegacyPluginOptions(rawOpts: unknown): { readonly imported: StoredSettingsOverrides; readonly warnings: string[] } {
  const warnings: string[] = [], imported: Record<string, any> = {};
  if (!isPlainRecord(rawOpts)) return { imported, warnings };
  for (const [section, allOff, fields] of LEGACY_IMPORT_GROUPS) {
    const raw = rawOpts[section];
    if (raw === false) { imported[section] = { ...allOff }; continue; }
    if (!isPlainRecord(raw)) continue;
    const out: Record<string, unknown> = raw.enabled === false ? { ...allOff } : {};
    for (const [k, pick] of fields) { const val = pick(raw[k]); if (val !== undefined) out[k] = val; }
    if (Object.keys(out).length > 0) imported[section] = out;
  }
  for (const key of ["skills", "worktrees"] as const) if (rawOpts[key] === false) imported[key] = false;
  const authMethod = normalizeAuthMethodValue(rawOpts.authMethod);
  if (authMethod) imported.authMethod = authMethod;
  const rawQb = rawOpts.quotaBridge;
  if (isPlainRecord(rawQb)) {
    const qb: NonNullable<StoredSettingsOverrides["quotaBridge"]> = {};
    if (rawQb.enabled === false) qb.enabled = false;
    if (rawQb.port !== undefined) {
      const validPort = normalizeStoredPort(rawQb.port);
      if (validPort !== undefined) qb.port = validPort;
      else if (rawQb.port !== 0) warnings.push("The quota bridge port in opencode.json(c) is invalid and was not imported. Set a valid port from 1 to 65535 in Antigravity Settings.");
    }
    if (rawQb.token !== undefined) {
      if (isValidQuotaBridgeToken(rawQb.token)) qb.token = rawQb.token;
      else warnings.push("The quota bridge token in opencode.json(c) is invalid and was not imported. Set a valid token in Antigravity Settings.");
    }
    if (Object.keys(qb).length > 0) imported.quotaBridge = qb;
  }
  return { imported: pruneEmptyOverrides(imported as StoredSettingsOverrides), warnings };
}

/** Merges imported `opencode.json(c)` options underneath existing stored overrides so stored values win. */
export function mergeImportedOverrides(existing: StoredSettingsOverrides, imported: StoredSettingsOverrides): StoredSettingsOverrides {
  const out: Record<string, any> = {};
  for (const section of new Set([...Object.keys(imported), ...Object.keys(existing)])) {
    const imp = (imported as Record<string, any>)[section], cur = (existing as Record<string, any>)[section];
    const merged = isPlainRecord(imp) || isPlainRecord(cur)
      ? { ...(isPlainRecord(imp) ? (cloneSection(imp) as Record<string, unknown>) : {}), ...(isPlainRecord(cur) ? (cloneSection(cur) as Record<string, unknown>) : {}) }
      : cloneSection(cur !== undefined ? cur : imp);
    if (isPlainRecord(merged) ? Object.keys(merged).length > 0 : cur !== undefined || imp !== undefined) out[section] = merged;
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
    if (spec.secret) continue;
    const a = readSpec(prev as unknown as Record<string, any>, spec);
    const b = readSpec(next as unknown as Record<string, any>, spec);
    const same = spec.kind === "stringList" ? sameStringList(a, b) : a === b;
    if (!same) changed.push(spec.key);
  }
  if (prevToken !== nextToken) {
    const tokenPosition = SETTING_FIELD_ORDER.get("quotaBridge.enabled") ?? changed.length;
    const insertAt = changed.findIndex((key) => (SETTING_FIELD_ORDER.get(key) ?? -1) > tokenPosition);
    changed.splice(insertAt === -1 ? changed.length : insertAt, 0, "quotaBridge.token");
  }
  return changed;
}

export function resolveQuotaBridgeTokenState(overrides: StoredSettingsOverrides, externalEnvToken: string | undefined): { readonly info: AgyQuotaBridgeTokenInfo; readonly effectiveToken?: string } {
  if (externalEnvToken) return { info: { configured: true, source: "env", readOnly: true, masked: maskSecretToken(externalEnvToken) }, effectiveToken: externalEnvToken };
  const stored = overrides.quotaBridge?.token;
  if (isValidQuotaBridgeToken(stored)) return { info: { configured: true, source: "storage", readOnly: false, masked: maskSecretToken(stored) }, effectiveToken: stored };
  return { info: { configured: false, source: "none", readOnly: false }, effectiveToken: undefined };
}

export function resolveQuotaBridgePortState(overrides: StoredSettingsOverrides, externalEnvPort: number | undefined): { readonly info: AgyQuotaBridgePortInfo; readonly effectivePort: number } {
  if (externalEnvPort !== undefined) return { info: { port: externalEnvPort, source: "env", readOnly: true }, effectivePort: externalEnvPort };
  const stored = normalizeStoredPort(overrides.quotaBridge?.port);
  return stored !== undefined ? { info: { port: stored, source: "storage", readOnly: false }, effectivePort: stored } : { info: { port: 0, source: "default", readOnly: false }, effectivePort: 0 };
}

export function applyPatchToOverrides(
  current: StoredSettingsOverrides,
  patch: AgyUpdateSettingsInput,
  getExternalEnvQuotaToken: () => string | undefined,
  getExternalEnvQuotaPort?: () => number | undefined,
): OverridesMutationResult {
  if (!isPlainRecord(patch)) return err("invalid_input", "Settings update request must be an object.");
  const next = cloneOverrides(current, true);
  for (const section of VALID_SECTIONS) {
    const sectionPatch = (patch as Record<string, unknown>)[section];
    if (sectionPatch === undefined) continue;
    const specs = FIELDS_BY_SECTION.get(section) ?? [];
    if (!NESTED_SECTIONS.has(section)) {
      const spec = specs[0];
      if (!spec) continue;
      const h = SPEC_HANDLERS[spec.kind], val = h.sanitize(sectionPatch);
      if (val === undefined) return err(...h.error(spec.key));
      writeSpec(next, spec, val);
      continue;
    }
    if (!isPlainRecord(sectionPatch)) return err("invalid_input", `${section} settings must be an object.`);
    const isQb = section === "quotaBridge";
    const extPort = isQb ? getExternalEnvQuotaPort?.() : undefined, extToken = isQb ? getExternalEnvQuotaToken() : undefined;
    for (const spec of specs) {
      if (!spec.field) continue;
      const rawField = sectionPatch[spec.field];
      if (rawField === undefined) continue;
      if (isQb && (spec.kind === "port" || spec.secret)) {
        const isPort = spec.kind === "port", envSet = isPort ? extPort !== undefined : Boolean(extToken);
        if (envSet) return err(isPort ? "port_env_locked" : "token_env_locked", `Quota bridge ${isPort ? "port" : "token"} is read-only while ${isPort ? QUOTA_BRIDGE_PORT_ENV : QUOTA_BRIDGE_TOKEN_ENV} is set.`);
        if (rawField === null || (isPort ? rawField === 0 : rawField === "")) {
          if (isPlainRecord(next.quotaBridge)) delete next.quotaBridge[spec.field];
          continue;
        }
      }
      const h = SPEC_HANDLERS[spec.kind], val = h.sanitize(rawField);
      if (val === undefined) return err(...h.error(spec.key));
      writeSpec(next, spec, val);
    }
  }
  return { ok: true, next: pruneEmptyOverrides(next as StoredSettingsOverrides) };
}

export function applyResetToOverrides(current: StoredSettingsOverrides, input: AgyResetSettingsInput | undefined): OverridesMutationResult {
  if (input !== undefined && !isPlainRecord(input)) return err("invalid_input", "Settings reset request must be an object.");
  const sections = Array.isArray(input?.sections) ? input.sections : [], keys = Array.isArray(input?.keys) ? input.keys : [];
  if (sections.length === 0 && keys.length === 0) return { ok: true, next: {} };
  const next = cloneOverrides(current);
  for (const rawSection of sections) {
    if (typeof rawSection !== "string" || !VALID_SECTIONS.has(rawSection as AgySettingsSection)) return err("invalid_input", `Unknown settings section "${String(rawSection)}". Valid sections: ${[...VALID_SECTIONS].join(", ")}.`);
    delete next[rawSection];
  }
  for (const rawKey of keys) {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key) continue;
    if (VALID_SECTIONS.has(key as AgySettingsSection)) { delete next[key]; continue; }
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
    const rootNs = getSafeRootMcpNamespace(rawNs);
    if (rootNs && !INTERNAL_MCP_SERVER_NAMES.has(rootNs.toLowerCase())) liveNamespaceSet.add(rootNs);
  }
  const cfgEntries = [...configByName.entries()], cfgNames = cfgEntries.map(([n]) => n), cmNames = new Set(resolveCodeModeMcpTargets(cfgEntries, { enabled: true, mcpAllow: cfgNames, mcpDeny: [] }).map((t) => t.name)), fwdNames = new Set(buildForwardedMcpServers(cfgEntries, { enabled: true, allow: cfgNames, deny: [] }).names);
  return [...new Set([...configByName.keys(), ...statusByName.keys(), ...liveNamespaceSet])]
    .sort((a, b) => a.localeCompare(b)).map((name) => {
      const cfg = configByName.get(name);
      const disabled = cfg?.disabled === true ? true : undefined;
      const inLiveNamespaces = liveNamespaceSet.has(name);
      return {
        name,
        type: cfg?.type === "local" ? "local" : cfg?.type === "remote" ? "remote" : "unknown",
        status: statusByName.get(name) ?? (cfg ? normalizeMcpServerStatus(undefined, disabled) : inLiveNamespaces ? "connected" : "unknown"),
        ...(disabled !== undefined ? { disabled } : {}),
        ...(typeof cfg?.codemode === "boolean" ? { codemode: cfg.codemode } : {}),
        codeModeEligible: cfg ? cmNames.has(name) : inLiveNamespaces || statusByName.get(name) === "connected",
        forwardEligible: cfg ? fwdNames.has(name) : false,
      };
    });
}

export const toBridgeCodeModeOptions = (s: AgyEffectiveSettings): CodeModeOptions => ({ enabled: s.codeMode.enabled, mcpAllow: [...s.codeMode.mcpAllow], mcpDeny: [...s.codeMode.mcpDeny], mcpAllowlistOnly: s.codeMode.mcpAllowlistOnly });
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
