import { createHash } from "node:crypto"

const stamp = "opencode-freehand/submission"
const digest = text => createHash("sha256").update(text).digest("hex")

export function rememberSubmission(event, originals) {
  const prompt = event.prompt
  event.metadata ??= {}
  event.metadata[stamp] = { hash: digest(prompt.text), files: prompt.files?.length ?? 0,
    skills: (prompt.skills ?? []).map(s => s.id), agents: prompt.agents?.length ?? 0 }
  originals.set(event.messageID, prompt.text)
  if (originals.size > 64) originals.delete(originals.keys().next().value)
}

// Read OpenCode's stored user messages. The model-ready request may also contain
// synthetic user messages, automatic reminders and text inserted by context hooks.
export function submitted(messages, previousID, originals = new Map()) {
  const records = []
  for (const message of [...messages].reverse()) {
    if (message.id === previousID) break
    if (message.type === "assistant" && message.time?.completed) break
    if (message.type === "user") records.unshift(message)
  }
  if (!records.length) throw new Error("No new submitted OpenCode message for this FreeHand turn.")
  const blocks = []
  for (const message of records) {
    const expected = message.metadata?.[stamp]
    const text = originals.get(message.id) ?? message.text
    if (expected && (digest(text) !== expected.hash || expected.files !== (message.files?.length ?? 0) ||
        JSON.stringify(expected.skills) !== JSON.stringify((message.skills ?? []).map(s => s.id)) ||
        expected.agents !== (message.agents?.length ?? 0))) {
      throw new Error("An OpenCode prompt hook changed this submission. Resend it with the rewriting hook disabled.")
    }
    if (text) blocks.push({ type: "text", text })
    for (const file of message.files ?? []) {
      const data = file.data ?? file.uri?.match(/^data:[^,]*;base64,(.*)$/s)?.[1]
      const mime = file.mime ?? file.uri?.match(/^data:([^;,]+)/)?.[1]
      if (typeof data !== "string" || !/^text\//.test(mime)) throw new Error("VibeGuard requires an inspectable text attachment.")
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(data, "base64"))
      blocks.push({ type: "resource", resource: { uri: "attachment:" + encodeURIComponent(file.name ?? "text"), mimeType: mime, text } })
    }
    for (const skill of message.skills ?? []) {
      blocks.push({ type: "text", text: `Use the OpenCode skill ${skill.id}.` })
    }
    if (message.agents?.length) throw new Error("An attached OpenCode agent cannot run inside a FreeHand turn.")
  }
  if (!blocks.length) throw new Error("The submitted message contains no text.")
  return { blocks, id: records.at(-1).id }
}
