import { randomUUID } from "node:crypto"

const unknownUsage = { inputTokens: {}, outputTokens: {} }

function outputEvents(send) {
  let active, id
  function end() {
    if (active) send({ type: active + "-end", id })
    active = undefined
  }
  return {
    end,
    update(event) {
      if (["agent_message_chunk", "agent_thought_chunk"].includes(event.sessionUpdate)) {
        if (event.content.type !== "text") return
        const kind = event.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning"
        if (active !== kind) {
          end()
          active = kind
          id = randomUUID()
          send({ type: kind + "-start", id })
        }
        send({ type: kind + "-delta", id, delta: event.content.text })
      } else if (event.sessionUpdate === "tool_call") {
        end()
        send({ type: "tool-call", toolCallId: event.toolCallId, toolName: "freehand_bash",
          input: JSON.stringify(event.rawInput ?? { description: event.title }), providerExecuted: true, dynamic: true })
      } else if (event.sessionUpdate === "tool_call_update") {
        const output = (event.content ?? []).map(item => item.content?.text ?? "").join("")
        send({ type: "tool-result", toolCallId: event.toolCallId, toolName: "freehand_bash",
          result: output, isError: event.status === "failed", preliminary: event.status === "in_progress", dynamic: true })
      }
    },
  }
}

export function languageModel(serve) {
  return {
    specificationVersion: "v3", provider: "freehand", modelId: "default", supportedUrls: {},
    async doGenerate() { throw new Error("Use FreeHand in a streaming OpenCode chat.") },
    async doStream(options) {
      const headers = new Headers(options.headers)
      const kind = headers.get("x-freehand-kind")
      const sessionID = headers.get("x-freehand-session")
      if (!sessionID || !["primary", "title"].includes(kind)) throw new Error("Unsupported FreeHand request.")
      if (kind === "primary" && headers.get("x-freehand-agent") === "plan") {
        throw new Error("FreeHand executes commands directly. Switch from Plan to Build to use it.")
      }
      let cancel
      const stream = new ReadableStream({
        start(controller) {
          const send = event => controller.enqueue(event)
          const out = outputEvents(send)
          const finish = (unified, raw) => {
            out.end()
            send({ type: "finish", finishReason: { unified, raw }, usage: unknownUsage })
            controller.close()
          }
          send({ type: "stream-start", warnings: [] })
          if (kind === "title") {
            out.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FreeHand chat" } })
            finish("stop", "end_turn")
            return
          }
          const sink = {
            update: out.update,
            hostCall(id, name, input) {
              out.end()
              send({ type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify(input) })
              finish("tool-calls", "tool_calls")
            },
            finish({ stopReason }) {
              const reasons = { end_turn: "stop", refusal: "content-filter", max_tokens: "length", max_turn_requests: "length" }
              finish(reasons[stopReason] ?? "other", stopReason)
            },
            error(error) { controller.error(error) },
          }
          try { cancel = serve(sessionID, options, sink) }
          catch (error) { sink.error(error) }
        },
        cancel() { cancel?.() },
      })
      return { stream }
    },
  }
}
