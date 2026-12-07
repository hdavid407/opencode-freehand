import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, isAbsolute, join } from "node:path"
import { Plugin, Model, Provider } from "@opencode/plugin"
import { Worker } from "./acp.js"
import { languageModel } from "./model.js"
import { openBridge } from "./bridge.js"
import { createGuard } from "./guard.js"
import { rememberSubmission, submitted } from "./submitted.js"
import { Turn, hostResult } from "./turn.js"

export default Plugin.define({
  id: "opencode-freehand",
  async setup(ctx) {
    const originals = new Map()
    const workers = new Map()
    const turns = new Map()
    const localPython = fileURLToPath(new URL("./.venv/bin/python", import.meta.url))
    const python = ctx.options.python ?? (ctx.options.binary ? join(dirname(ctx.options.binary), "python") : localPython)
    if (!isAbsolute(python)) throw new Error("FreeHand requires an absolute Python interpreter path.")
    let disposed = false
    async function run(sessionID, turn) {
      const signal = turn.abort.signal
      const key = "acp-session/" + sessionID
      const [chat, messages, saved] = await Promise.all([
        ctx.session.get({ sessionID }), ctx.session.context({ sessionID }), ctx.storage.get(key),
      ])
      const cwd = chat.location?.directory
      if (!cwd || !isAbsolute(cwd)) throw new Error("Missing session working directory.")
      if (saved && saved.directory !== cwd) throw new Error("Start a new FreeHand chat after moving to a different working directory.")
      const { blocks, id } = submitted(messages, saved?.lastMessage, originals)
      let worker = workers.get(sessionID)
      try {
        signal.throwIfAborted()
        if (!worker) {
          if (!existsSync(python)) throw new Error("Install the pinned FreeHand Python environment on the OpenCode server.")
          const guard = await createGuard(cwd, ctx.options.vibeGuardPath, ctx.storage, sessionID)
          const bridge = await openBridge(() => turns.get(sessionID), () => ctx.skill.list())
          try {
            signal.throwIfAborted()
            worker = new Worker(python, cwd, guard, bridge)
          } catch (error) { bridge.close(); throw error }
          workers.set(sessionID, worker)
          const current = worker
          worker.closed.then(() => {
            if (workers.get(sessionID) === current) workers.delete(sessionID)
            clearTimeout(current.idle)
          })
          const stop = () => current.close()
          signal.addEventListener("abort", stop, { once: true })
          const timeout = setTimeout(stop, 30000)
          try { await worker.open(saved) }
          finally { clearTimeout(timeout); signal.removeEventListener("abort", stop) }
        }
        clearTimeout(worker.idle)
        signal.throwIfAborted()
        // Reserve the submitted ID before dispatch. A lost reply must never
        // automatically replay a turn which may have edited the checkout.
        await ctx.storage.set(key, { directory: cwd, id: worker.id, lastMessage: id })
        for (const message of messages) originals.delete(message.id)
        return await worker.prompt(blocks, signal, update => turn.update(update))
      } catch (error) {
        worker?.close()
        if (workers.get(sessionID) === worker) workers.delete(sessionID)
        throw error instanceof Error ? error : new Error(error?.message ?? "FreeHand request failed.")
      } finally {
        if (worker && workers.get(sessionID) === worker) {
          worker.idle = setTimeout(() => { workers.delete(sessionID); worker.close() }, 300000)
          worker.idle.unref()
        }
      }
    }

    function serve(sessionID, options, sink) {
      if (disposed) throw new Error("FreeHand provider was unloaded.")
      let turn = turns.get(sessionID)
      if (turn) {
        if (!turn.pending) throw new Error("FreeHand is already working in this chat.")
        try { turn.resume(options.prompt, async id => hostResult(await ctx.session.context({ sessionID }), id)) }
        catch (error) { turn.stop(); throw error }
        turn.attach(options, sink)
      } else {
        turn = new Turn()
        turns.set(sessionID, turn)
        turn.attach(options, sink)
        run(sessionID, turn).then(result => turn.sink?.finish(result), error => turn.sink?.error(error))
          .finally(() => { turn.detach(); turn.stop(); turns.delete(sessionID) })
      }
      return () => { if (turn.sink === sink) turn.stop() }
    }

    const provider = Provider.ID.make("freehand")
    const defaults = Model.Info.default(provider, Model.ID.make("default"))
    await ctx.provider.transform(editor => editor.add({
      info: { ...Provider.Info.empty(provider), name: "FreeHand", activation: "enabled", package: "aisdk:opencode-freehand" },
      models: [{ ...defaults, name: "FreeHand", capabilities: { ...defaults.capabilities, input: ["text"], tools: true } }],
    }))
    const scope = { providerID: "freehand" }
    await ctx.aisdk.hook("sdk", event => {
      event.sdk = { languageModel: () => languageModel(serve) }
    }, scope)
    await ctx.session.hook("prompt", async event => {
      const chat = await ctx.session.get({ sessionID: event.sessionID })
      if (chat.model?.providerID === "freehand") rememberSubmission(event, originals)
    })
    await ctx.session.hook("title", async event => {
      const chat = await ctx.session.get({ sessionID: event.sessionID })
      if (chat.model?.providerID === "freehand") event.result = "FreeHand chat"
    })
    await ctx.session.hook("model.request", event => {
      event.headers["x-freehand-kind"] = event.kind
      event.headers["x-freehand-session"] = event.sessionID
      event.headers["x-freehand-agent"] = event.agent
    }, scope)
    await ctx.session.hook("retry", event => { event.decision = { retry: false } }, scope)
    const watch = new AbortController()
    const events = ctx.event.subscribe({ types: ["session.execution.interrupted", "session.execution.failed", "session.deleted"], signal: watch.signal })
    const monitor = (async () => {
      for await (const e of events) turns.get(e.data.sessionID)?.stop()
    })()
    monitor.catch(() => { if (!disposed) for (const turn of turns.values()) turn.stop() })
    return () => {
      disposed = true
      watch.abort()
      for (const turn of turns.values()) turn.stop()
      for (const worker of workers.values()) { clearTimeout(worker.idle); worker.close() }
    }
  },
})
