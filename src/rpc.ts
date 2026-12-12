import { Rpc } from "@opencode/plugin/rpc";

export type AgyBlockKind = "cooldown" | "tos_disabled" | "none";

export interface AgyBlockState {
  readonly kind: AgyBlockKind;
  readonly untilMs?: number;
  readonly message?: string;
}

export const AGY_RPC_ID = "agy-client" as const;

export const AGY_RPC_EVENT_TYPES = {
  quotaUpdated: `rpc.${AGY_RPC_ID}.quota_updated`,
  stateChanged: `rpc.${AGY_RPC_ID}.state_changed`,
  sessionReset: `rpc.${AGY_RPC_ID}.session_reset`,
} as const;

const QUOTA_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string" },
    percentRemaining: { type: "number" },
    label: { type: "string" },
    resetTimeIso: { type: "string" },
  },
  required: ["name", "percentRemaining", "label"],
  additionalProperties: false,
} as const;

const BLOCK_KIND_SCHEMA = {
  type: "string",
  enum: ["cooldown", "tos_disabled", "none"],
} as const;

const BLOCK_STATE_SCHEMA = {
  type: "object",
  properties: {
    kind: BLOCK_KIND_SCHEMA,
    untilMs: { type: "number" },
    message: { type: "string" },
  },
  required: ["kind"],
  additionalProperties: false,
} as const;

/**
 * Plugin RPC surface for `opencode-agy-client`.
 *
 * Schemas are plain JSON Schema so the definitions carry no extra runtime dependency.
 * `status` reports bridge state (including optional Markdown and block state), `quota`
 * reports `agy usage` data, and `reset` drops one session's ACP process. Emitted events
 * push fresh quota snapshots and cooldown/ToS state transitions to subscribers.
 */
export const AgyRpc = Rpc.define({
  id: AGY_RPC_ID,
  methods: {
    status: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          verbose: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          summary: { type: "string" },
          markdown: { type: "string" },
          agyVersion: { type: "string" },
          modelCount: { type: "number" },
          activeSessionCount: { type: "number" },
          apiKeyAuth: { type: "boolean" },
          tui: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
              commands: { type: "boolean" },
              quotaIndicator: { anyOf: [{ type: "boolean" }, { type: "string", enum: ["auto"] }] },
              sidebar: { type: "boolean" },
            },
            required: ["enabled", "commands", "quotaIndicator"],
            additionalProperties: false,
          },
          block: BLOCK_STATE_SCHEMA,
        },
        required: ["summary", "modelCount", "activeSessionCount", "apiKeyAuth"],
        additionalProperties: false,
      },
    },
    quota: {
      input: {
        type: "object",
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          text: { type: "string" },
          entries: {
            type: "array",
            items: QUOTA_ENTRY_SCHEMA,
          },
        },
        required: ["text", "entries"],
        additionalProperties: false,
      },
      errors: {
        quota_failed: {
          type: "object",
          properties: {
            message: { type: "string" },
            kind: BLOCK_KIND_SCHEMA,
            untilMs: { type: "number" },
          },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
    reset: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          reset: { type: "boolean" },
          sessionID: { type: "string" },
        },
        required: ["reset", "sessionID"],
        additionalProperties: false,
      },
    },
  },
  events: {
    quota_updated: {
      schema: {
        type: "object",
        properties: {
          count: { type: "number" },
          text: { type: "string" },
          entries: {
            type: "array",
            items: QUOTA_ENTRY_SCHEMA,
          },
          updatedAt: { type: "number" },
        },
        required: ["count", "text", "entries", "updatedAt"],
        additionalProperties: false,
      },
    },
    state_changed: {
      schema: BLOCK_STATE_SCHEMA,
    },
    session_reset: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
  },
});
