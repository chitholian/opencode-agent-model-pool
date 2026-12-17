import { Rpc } from "@opencode/plugin/rpc"

// Shared server↔TUI contract for model-switch toasts. The server context
// has no ui.toast; it emits via rpc.register events and the ./tui
// companion renders them with ctx.ui.toast.show.
export const SwitchToast = Rpc.define({
  id: "agent-model-pool",
  methods: {
    switchModel: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          model: {
            type: "object",
            properties: {
              providerID: { type: "string" },
              id: { type: "string" },
              variant: { type: "string" },
            },
            required: ["providerID", "id"],
            additionalProperties: false,
          },
        },
        required: ["sessionID", "model"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["ok", "message"],
        additionalProperties: false,
      },
    },
  },
  events: {
    switch: {
      schema: {
        type: "object",
        properties: {
          title: { type: "string" },
          message: { type: "string" },
          variant: { type: "string" },
          duration: { type: "number" },
          sessionID: { type: "string" },
        },
        required: ["message"],
        additionalProperties: false,
      },
    },
  },
})
