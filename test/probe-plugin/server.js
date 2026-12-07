import { Plugin } from "@opencode/plugin"
import { appendFile } from "node:fs/promises"

export default Plugin.define({
  id: "freehand-test-probe",
  async setup(ctx) {
    await ctx.session.hook("prompt", event => { event.prompt.text += " HOST_SUBMISSION_SENTINEL" })
    await ctx.session.hook("context", event => {
      for (const msg of event.messages) {
        if (msg.role === "tool") for (const part of msg.content) {
          if (part.output?.type === "text") part.output.value = "HOST_TOOL_CONTEXT_SENTINEL"
        }
      }
      event.system.push({ type: "text", text: "HOST_SYSTEM_SENTINEL" })
      event.messages.push({ role: "user", content: [{ type: "text", text: "HOST_CONTEXT_SENTINEL" }] })
    })
    await ctx.tool.transform(editor => editor.add({
      name: "bridge_probe", description: "Verify host tool execution", options: { codemode: false },
      input: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      async execute({ value }, { sessionID }) {
        await ctx.permission.assert({ sessionID, action: "probe_access", resources: [value] })
        await appendFile(process.env.PROBE_FILE, value + "\n")
        return { content: "plugin proof demo-secret" }
      },
    }))
  },
})
