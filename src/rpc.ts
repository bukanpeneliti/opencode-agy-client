import { Rpc } from "@opencode/plugin/rpc";

/**
 * Plugin RPC surface for `opencode-agy-client`.
 *
 * Schemas are plain JSON Schema so the definitions carry no extra runtime dependency.
 * `status` reports bridge state, `quota` reports `agy usage` data, and `reset` drops one
 * session's ACP process. Emitted events mirror those results for subscribers.
 */
export const AgyRpc = Rpc.define({
  id: "agy-client",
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
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                percentRemaining: { type: "number" },
                label: { type: "string" },
                resetTimeIso: { type: "string" },
              },
              required: ["name", "percentRemaining", "label"],
              additionalProperties: false,
            },
          },
        },
        required: ["text", "entries"],
        additionalProperties: false,
      },
      errors: {
        quota_failed: {
          type: "object",
          properties: { message: { type: "string" } },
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
        properties: { count: { type: "number" } },
        required: ["count"],
        additionalProperties: false,
      },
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
