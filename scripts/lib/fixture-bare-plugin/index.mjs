import * as Plugin from "@opencode/plugin/promise/plugin";

export const BARE_PLUGIN_TOOL_NONCE = "BARE-PLUGIN-TOOL-OK";

export default Plugin.define({
  id: "openchamber-bare-fixture",
  setup(ctx) {
    ctx.tool.transform((ed) => {
      ed.add({
        name: "openchamber_probe",
        description: "Bare Code Mode probe tool registered without a namespace",
        annotations: { readOnlyHint: true },
        options: { codemode: true },
        input: { type: "object", properties: {} },
        execute: async () => ({ content: BARE_PLUGIN_TOOL_NONCE }),
      });
    });
  },
});
