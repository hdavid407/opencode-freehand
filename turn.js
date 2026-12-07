import { randomUUID } from "node:crypto"

// An ACP prompt can span OpenCode steps. A host-tool call ends the current
// provider stream. OpenCode runs the tool and its next request carries the result.
export class Turn {
  constructor() {
    this.abort = new AbortController()
    this.commands = new Map()
  }
  attach(options, sink) {
    this.tools = new Map((options.tools ?? []).filter(t => t.type === "function").map(t => [t.name, t]))
    this.sink = sink
    const stop = () => this.stop()
    options.abortSignal?.addEventListener("abort", stop, { once: true })
    this.detach = () => options.abortSignal?.removeEventListener("abort", stop)
    if (options.abortSignal?.aborted) this.stop()
  }
  // A FreeHand bash command can itself be waiting for a host tool. OpenCode
  // needs each provider-executed call and its final result in the same step.
  update(event) {
    if (event.sessionUpdate === "tool_call") {
      this.commands.set(event.toolCallId, event)
      return
    }
    if (event.sessionUpdate === "tool_call_update") {
      const call = this.commands.get(event.toolCallId)
      if (!call || !["completed", "failed"].includes(event.status)) return
      this.commands.delete(event.toolCallId)
      this.sink?.update(call)
    }
    this.sink?.update(event)
  }
  async call(name, input) {
    if (!this.tools.has(name)) throw new Error("OpenCode does not offer this tool to the active agent.")
    if (!this.sink || this.pending) throw new Error("Another OpenCode tool call is pending.")
    const id = "fh_" + randomUUID()
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject }
      this.sink.hostCall(id, name, input)
      this.detach()
      this.sink = undefined
    })
  }
  resume(prompt, readResult) {
    if (!this.pending) throw new Error("Unexpected tool continuation.")
    const last = prompt.findLast(m => m.role === "tool")
    const result = last?.content.find(part => part.type === "tool-result" && part.toolCallId === this.pending.id)
    if (!result) throw new Error("The host tool result does not belong to this FreeHand turn.")
    const pending = this.pending
    this.pending = undefined
    pending.resolve(readResult(pending.id))
  }
  stop() {
    this.abort.abort()
    this.pending?.reject(new Error("OpenCode stopped the tool call."))
    this.pending = undefined
  }
}


// Read the settled host result after tool hooks, before context hooks can
// replace it with placeholders from a different redaction session.
export function hostResult(messages, id) {
  for (const message of [...messages].reverse()) {
    if (message.type !== "assistant") continue
    const state = message.content.find(part => part.type === "tool" && part.id === id)?.state
    if (!state) continue
    if (state.status === "error") throw new Error(state.error?.message ?? "OpenCode tool execution failed.")
    if (state.status !== "completed" || !state.content?.every(part => part.type === "text")) {
      throw new Error("The FreeHand bridge accepts completed text tool results only.")
    }
    return state.content.map(part => part.text).join("\n")
  }
  throw new Error("The settled OpenCode tool result is unavailable.")
}
