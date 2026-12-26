import { Rpc } from "@opencode/plugin/rpc";
import { AGY_RPC_ID } from "./rpc-events.js";

export { AGY_RPC_EVENT_TYPES, AGY_RPC_ID, QUOTA_BRIDGE_TOKEN_MIN_LENGTH } from "./rpc-events.js";

const BLOCK_KINDS = ["cooldown", "tos_disabled", "none"] as const;
const COOLDOWN_BUCKETS = ["global", "claude-gpt", "gemini", "other"] as const;
const COOLDOWN_KINDS = ["allowance", "burst", "unavailable"] as const;
export const AUTH_METHODS = ["", "oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"] as const;
const GUI_QUOTA_PILL_MODES = ["auto", "always", "off"] as const;
const TOKEN_SOURCES = ["env", "storage", "none"] as const;
const PORT_SOURCES = ["env", "storage", "default"] as const;
const SETTINGS_SECTIONS = ["tui", "gui", "updates", "codeMode", "skills", "worktrees", "quotaBridge", "authMethod", "mcpForward"] as const;
const MCP_TYPES = ["local", "remote", "unknown"] as const;
const MCP_STATUSES = ["connected", "pending", "disabled", "failed", "needs_auth", "unknown"] as const;
const SETTINGS_ERROR_CODES = ["token_env_locked", "invalid_token", "port_env_locked", "invalid_port", "invalid_auth_method", "invalid_input", "storage_failed"] as const;

export type AgyBlockKind = (typeof BLOCK_KINDS)[number];
export type AgyAuthMethodSetting = (typeof AUTH_METHODS)[number];
export type AgyQuotaIndicatorSetting = "auto" | boolean;
export type AgyGuiQuotaPillSetting = (typeof GUI_QUOTA_PILL_MODES)[number];
export type AgyQuotaBridgeTokenSource = (typeof TOKEN_SOURCES)[number];
export type AgyQuotaBridgePortSource = (typeof PORT_SOURCES)[number];
export type AgySettingsSection = (typeof SETTINGS_SECTIONS)[number];
type AgyAvailableMcpServerType = (typeof MCP_TYPES)[number];
export type AgyAvailableMcpServerStatus = (typeof MCP_STATUSES)[number];
export type AgySettingsErrorCode = (typeof SETTINGS_ERROR_CODES)[number];

export interface AgyBlockState {
  readonly kind: AgyBlockKind;
  readonly untilMs?: number;
  readonly message?: string;
}

export interface AgyCooldownInfo {
  readonly bucket: (typeof COOLDOWN_BUCKETS)[number];
  readonly remainingSec: number;
  readonly untilMs: number;
  readonly reason: string;
  readonly kind?: (typeof COOLDOWN_KINDS)[number];
}

export interface AgyTuiSettings {
  readonly quotaIndicator: AgyQuotaIndicatorSetting;
  readonly sidebar: boolean;
  readonly commands: boolean;
}

export interface AgyQuotaBridgeTokenInfo {
  readonly configured: boolean;
  readonly source: AgyQuotaBridgeTokenSource;
  readonly readOnly: boolean;
  readonly masked?: string;
}

export interface AgyQuotaBridgePortInfo {
  readonly port: number;
  readonly source: AgyQuotaBridgePortSource;
  readonly readOnly: boolean;
}

export interface AgyEffectiveSettings {
  readonly tui: AgyTuiSettings;
  readonly gui: { readonly quotaPill: AgyGuiQuotaPillSetting; readonly commands: boolean };
  readonly updates: { readonly autoCheck: boolean };
  readonly codeMode: { readonly enabled: boolean; readonly mcpAllow: readonly string[]; readonly mcpDeny: readonly string[] };
  readonly skills: boolean;
  readonly worktrees: boolean;
  readonly quotaBridge: { readonly enabled: boolean; readonly port: number };
  readonly authMethod: AgyAuthMethodSetting;
  readonly mcpForward: { readonly enabled: boolean; readonly allow: readonly string[]; readonly deny: readonly string[] };
}

export interface AgySettingsOverrides {
  readonly tui?: Partial<AgyTuiSettings>;
  readonly gui?: Partial<AgyEffectiveSettings["gui"]>;
  readonly updates?: Partial<AgyEffectiveSettings["updates"]>;
  readonly codeMode?: Partial<AgyEffectiveSettings["codeMode"]>;
  readonly skills?: boolean;
  readonly worktrees?: boolean;
  readonly quotaBridge?: Partial<AgyEffectiveSettings["quotaBridge"]> & { readonly hasTokenOverride?: boolean };
  readonly authMethod?: AgyAuthMethodSetting;
  readonly mcpForward?: Partial<AgyEffectiveSettings["mcpForward"]>;
}

export interface AgyAvailableMcpServer {
  readonly name: string;
  readonly type: AgyAvailableMcpServerType;
  readonly status: AgyAvailableMcpServerStatus;
  readonly disabled?: boolean;
  readonly codemode?: boolean;
  readonly codeModeEligible: boolean;
  readonly forwardEligible: boolean;
}

export interface AgySettingsSnapshot {
  readonly effective: AgyEffectiveSettings;
  readonly overrides: AgySettingsOverrides;
  readonly quotaBridgeToken: AgyQuotaBridgeTokenInfo;
  readonly quotaBridgePort: AgyQuotaBridgePortInfo;
  readonly legacyOptionsNotice?: string;
  readonly duplicateConnectionsNotice?: string;
  readonly availableMcpServers: readonly AgyAvailableMcpServer[];
  readonly updatedAt: number;
}

export interface AgyUpdateSettingsInput {
  readonly tui?: Partial<AgyTuiSettings>;
  readonly gui?: { readonly quotaPill?: AgyGuiQuotaPillSetting | boolean; readonly commands?: boolean };
  readonly updates?: Partial<AgyEffectiveSettings["updates"]>;
  readonly codeMode?: Partial<AgyEffectiveSettings["codeMode"]>;
  readonly skills?: boolean;
  readonly worktrees?: boolean;
  readonly quotaBridge?: { readonly enabled?: boolean; readonly port?: number | null; readonly token?: string | null };
  readonly authMethod?: AgyAuthMethodSetting;
  readonly mcpForward?: Partial<AgyEffectiveSettings["mcpForward"]>;
}

export interface AgyResetSettingsInput {
  readonly sections?: readonly AgySettingsSection[];
  readonly keys?: readonly string[];
}

export interface AgySettingsChangedEvent extends AgySettingsSnapshot {
  readonly requiresRefresh: boolean;
  readonly changedKeys: readonly string[];
}

const str = { type: "string" } as const;
const num = { type: "number" } as const;
const bool = { type: "boolean" } as const;
const strArr = { type: "array", items: str } as const;
const enu = <const T extends readonly string[]>(values: T) => ({ type: "string", enum: values }) as const;
const obj = <const P extends Record<string, unknown>, const R extends readonly string[] | undefined = undefined>(
  properties: P,
  required?: R,
) =>
  (required
    ? { type: "object", properties, required, additionalProperties: false }
    : { type: "object", properties, additionalProperties: false }) as R extends readonly string[]
    ? { readonly type: "object"; readonly properties: P; readonly required: R; readonly additionalProperties: false }
    : { readonly type: "object"; readonly properties: P; readonly additionalProperties: false };

const QUOTA_ENTRY_SCHEMA = obj({ name: str, percentRemaining: num, label: str, resetTimeIso: str }, ["name", "percentRemaining", "label"]);
const BLOCK_KIND_SCHEMA = enu(BLOCK_KINDS);
const BLOCK_STATE_SCHEMA = obj({ kind: BLOCK_KIND_SCHEMA, untilMs: num, message: str }, ["kind"]);
const COOLDOWN_INFO_SCHEMA = obj(
  { bucket: enu(COOLDOWN_BUCKETS), remainingSec: num, untilMs: num, reason: str, kind: enu(COOLDOWN_KINDS) },
  ["bucket", "remainingSec", "untilMs", "reason"],
);
const QUOTA_INDICATOR_SCHEMA = { anyOf: [bool, enu(["auto"])] } as const;
const GUI_QUOTA_PILL_SCHEMA = enu(GUI_QUOTA_PILL_MODES);
const GUI_QUOTA_PILL_INPUT_SCHEMA = { anyOf: [GUI_QUOTA_PILL_SCHEMA, bool] } as const;
const QUOTA_BRIDGE_PORT_SCHEMA = { type: "number", minimum: 0, maximum: 65535 } as const;
const AUTH_METHOD_SCHEMA = enu(AUTH_METHODS);

const TUI_PROPS = { quotaIndicator: QUOTA_INDICATOR_SCHEMA, sidebar: bool, commands: bool } as const;
const GUI_PROPS = { quotaPill: GUI_QUOTA_PILL_SCHEMA, commands: bool } as const;
const GUI_INPUT_PROPS = { quotaPill: GUI_QUOTA_PILL_INPUT_SCHEMA, commands: bool } as const;
const UPDATES_PROPS = { autoCheck: bool } as const;
const CODE_MODE_PROPS = { enabled: bool, mcpAllow: strArr, mcpDeny: strArr } as const;
const QUOTA_BRIDGE_BASE_PROPS = { enabled: bool, port: QUOTA_BRIDGE_PORT_SCHEMA } as const;
const MCP_FORWARD_PROPS = { enabled: bool, allow: strArr, deny: strArr } as const;

const EFFECTIVE_SETTINGS_SCHEMA = obj(
  {
    tui: obj(TUI_PROPS, ["quotaIndicator", "sidebar", "commands"]),
    gui: obj(GUI_PROPS, ["quotaPill", "commands"]),
    updates: obj(UPDATES_PROPS, ["autoCheck"]),
    codeMode: obj(CODE_MODE_PROPS, ["enabled", "mcpAllow", "mcpDeny"]),
    skills: bool,
    worktrees: bool,
    quotaBridge: obj(QUOTA_BRIDGE_BASE_PROPS, ["enabled", "port"]),
    authMethod: AUTH_METHOD_SCHEMA,
    mcpForward: obj(MCP_FORWARD_PROPS, ["enabled", "allow", "deny"]),
  },
  [...SETTINGS_SECTIONS],
);

const SETTINGS_OVERRIDES_SCHEMA = obj({
  tui: obj(TUI_PROPS),
  gui: obj(GUI_PROPS),
  updates: obj(UPDATES_PROPS),
  codeMode: obj(CODE_MODE_PROPS),
  skills: bool,
  worktrees: bool,
  quotaBridge: obj({ ...QUOTA_BRIDGE_BASE_PROPS, hasTokenOverride: bool }),
  authMethod: AUTH_METHOD_SCHEMA,
  mcpForward: obj(MCP_FORWARD_PROPS),
});

const UPDATE_SETTINGS_INPUT_SCHEMA = obj({
  tui: obj(TUI_PROPS),
  gui: obj(GUI_INPUT_PROPS),
  updates: obj(UPDATES_PROPS),
  codeMode: obj(CODE_MODE_PROPS),
  skills: bool,
  worktrees: bool,
  quotaBridge: obj({
    enabled: bool,
    port: { anyOf: [QUOTA_BRIDGE_PORT_SCHEMA, { type: "null" }] },
    token: { anyOf: [str, { type: "null" }] },
  }),
  authMethod: AUTH_METHOD_SCHEMA,
  mcpForward: obj(MCP_FORWARD_PROPS),
});

const SETTINGS_SNAPSHOT_PROPERTIES = {
  effective: EFFECTIVE_SETTINGS_SCHEMA,
  overrides: SETTINGS_OVERRIDES_SCHEMA,
  quotaBridgeToken: obj({ configured: bool, source: enu(TOKEN_SOURCES), readOnly: bool, masked: str }, ["configured", "source", "readOnly"]),
  quotaBridgePort: obj({ port: QUOTA_BRIDGE_PORT_SCHEMA, source: enu(PORT_SOURCES), readOnly: bool }, ["port", "source", "readOnly"]),
  legacyOptionsNotice: str,
  duplicateConnectionsNotice: str,
  availableMcpServers: {
    type: "array",
    items: obj(
      { name: str, type: enu(MCP_TYPES), status: enu(MCP_STATUSES), disabled: bool, codemode: bool, codeModeEligible: bool, forwardEligible: bool },
      ["name", "type", "status", "codeModeEligible", "forwardEligible"],
    ),
  },
  updatedAt: num,
} as const;

const SETTINGS_SNAPSHOT_REQUIRED = ["effective", "overrides", "quotaBridgeToken", "quotaBridgePort", "availableMcpServers", "updatedAt"] as const;
const SETTINGS_SNAPSHOT_SCHEMA = obj(SETTINGS_SNAPSHOT_PROPERTIES, SETTINGS_SNAPSHOT_REQUIRED);
const SETTINGS_MUTATION_RESULT_SCHEMA = obj(
  { ...SETTINGS_SNAPSHOT_PROPERTIES, requiresRefresh: bool, changedKeys: strArr },
  [...SETTINGS_SNAPSHOT_REQUIRED, "requiresRefresh", "changedKeys"],
);
const SETTINGS_ERROR_SCHEMA = obj({ message: str, code: enu(SETTINGS_ERROR_CODES) }, ["message"]);

/** Plugin RPC surface for `opencode-agy-client`. */
export const AgyRpc = Rpc.define({
  id: AGY_RPC_ID,
  methods: {
    status: {
      input: obj({ sessionID: str, verbose: bool }),
      output: obj(
        {
          summary: str,
          markdown: str,
          agyVersion: str,
          modelCount: num,
          activeSessionCount: num,
          apiKeyAuth: bool,
          tui: obj({ enabled: bool, commands: bool, quotaIndicator: QUOTA_INDICATOR_SCHEMA, sidebar: bool }, ["enabled", "commands", "quotaIndicator"]),
          block: BLOCK_STATE_SCHEMA,
          cooldowns: { type: "array", items: COOLDOWN_INFO_SCHEMA },
        },
        ["summary", "modelCount", "activeSessionCount", "apiKeyAuth"],
      ),
    },
    quota: {
      input: obj({}),
      output: obj({ text: str, entries: { type: "array", items: QUOTA_ENTRY_SCHEMA } }, ["text", "entries"]),
      errors: { quota_failed: obj({ message: str, kind: BLOCK_KIND_SCHEMA, untilMs: num }, ["message"]) },
    },
    reset: {
      input: obj({ sessionID: str }, ["sessionID"]),
      output: obj({ reset: bool, sessionID: str }, ["reset", "sessionID"]),
    },
    getSettings: { input: obj({}), output: SETTINGS_SNAPSHOT_SCHEMA },
    updateSettings: {
      input: UPDATE_SETTINGS_INPUT_SCHEMA,
      output: SETTINGS_MUTATION_RESULT_SCHEMA,
      errors: { settings_error: SETTINGS_ERROR_SCHEMA },
    },
    resetSettings: {
      input: obj({ sections: { type: "array", items: enu(SETTINGS_SECTIONS) }, keys: strArr }),
      output: SETTINGS_MUTATION_RESULT_SCHEMA,
      errors: { settings_error: SETTINGS_ERROR_SCHEMA },
    },
  },
  events: {
    quota_updated: { schema: obj({ count: num, text: str, entries: { type: "array", items: QUOTA_ENTRY_SCHEMA }, updatedAt: num }, ["count", "text", "entries", "updatedAt"]) },
    state_changed: { schema: BLOCK_STATE_SCHEMA },
    session_reset: { schema: obj({ sessionID: str }, ["sessionID"]) },
    settings_changed: { schema: SETTINGS_MUTATION_RESULT_SCHEMA },
  },
});
