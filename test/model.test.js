import assert from "node:assert/strict"
import test from "node:test"
import { languageModel } from "../model.js"
import { fullScan } from "../opf.js"
import { submitted } from "../submitted.js"
import { Turn } from "../turn.js"

const headers = { "x-freehand-kind": "primary", "x-freehand-session": "chat", "x-freehand-agent": "build" }
const user = (id, text, fields) => ({ type: "user", id, text, ...fields })

test("submits fresh text and explicit attachments in order, once", () => {
  const records = [user("old", "old"), { type: "assistant", time: { completed: 1 } },
    user("1", "  preserve whitespace\n"), user("2", "", { files: [{ name: "a.txt", mime: "text/plain", data: "SGk=" }] })]
  const { id, blocks } = submitted(records)
  assert.deepEqual(blocks, [{ type: "text", text: "  preserve whitespace\n" },
    { type: "resource", resource: { uri: "attachment:a.txt", mimeType: "text/plain", text: "Hi" } }])
  assert.throws(() => submitted(records, id), /No new submitted/)
  assert.throws(() => submitted([user("3", "", { files: [{ mime: "image/png", data: "Kg==" }] })]), /inspectable/)
})

test("title, background and Plan requests do not dispatch a FreeHand turn", async () => {
  const model = languageModel(() => assert.fail("unexpected dispatch"))
  for (const kind of ["title", "compaction", "generate", "primary"]) {
    const response = model.doStream({ headers: { ...headers, "x-freehand-kind": kind, "x-freehand-agent": "plan" } })
    if (kind === "title") {
      const events = await Array.fromAsync((await response).stream)
      assert.equal(events.find(part => part.type === "text-delta").delta, "FreeHand chat")
    } else await assert.rejects(response)
  }
})

test("host dispatch requires a registered tool and matching call ID", async () => {
  const turn = new Turn()
  let id
  turn.attach({ tools: [{ type: "function", name: "probe" }] }, { hostCall(callID) { id = callID } })
  await assert.rejects(turn.call("unknown", {}), /does not offer/)
  const result = turn.call("probe", {})
  assert.throws(() => turn.resume([{ role: "tool", content: [] }]), /does not belong/)
  turn.resume([{ role: "tool", content: [{ type: "tool-result", toolCallId: id, output: { type: "text", value: "modified" } }] }], async () => "ok")
  assert.equal(await result, "ok")
})

test("stopping a pending host call releases its waiter", async () => {
  const turn = new Turn()
  turn.attach({ tools: [{ type: "function", name: "probe" }] }, { hostCall() {} })
  const promise = turn.call("probe", {})
  turn.stop()
  await assert.rejects(promise, /stopped/)
})

test("OPF checks overlapping windows and rejects partial coverage", async t => {
  let incomplete = false
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const texts = JSON.parse(options.body).texts
    return Response.json({ results: texts.map(text => ({
      truncated: incomplete, unmapped: 0, chars: text.length,
      spans: [...text.matchAll(/XY/g)].map(m => ({ label: "TEST", start: m.index, end: m.index + 2 })),
    })) })
  })
  const scan = fullScan({ maxChars: 8, batchMaxChars: 10, cacheTtlMs: 1000, timeoutMs: 5000 },
    { state: "ok", endpoint: () => "http://localhost" })
  assert.deepEqual(await scan(["1234567XYabc"]), [[{ label: "TEST", start: 7, end: 9 }]])
  incomplete = true
  await assert.rejects(scan(["new"]), /incomplete coverage/)
})
