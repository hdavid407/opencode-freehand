import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { Readable, Writable } from "node:stream"
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk"

// Each worker owns one chat. Persist only its FreeHand ID; FreeHand owns the transcript.
export class Worker {
  constructor(python, directory, guard, bridge) {
    this.directory = directory
    this.bridge = bridge
    const entry = fileURLToPath(new URL("./guarded_acp.py", import.meta.url))
    const child = spawn(python, ["-I", entry], { cwd: directory, stdio: ["pipe", "pipe", "pipe", "pipe"] })
    const channel = child.stdio[3]
    channel.on("error", () => this.close())
    const lines = createInterface({ input: channel })
    lines.on("line", async line => {
      let reply
      try {
        const [op, values] = JSON.parse(line)
        reply = { values: await guard(op, values) }
      } catch (error) {
        this.guardError = error
        reply = { error: "VibeGuard could not inspect this request." }
      }
      if (!channel.destroyed) channel.write(JSON.stringify(reply) + "\n")
    })
    this.child = child
    child.stderr.resume() // diagnostics may include model or workspace data
    this.exit = new AbortController()
    this.closed = new Promise(resolve => {
      child.once("error", error => resolve(error))
      child.once("close", code => resolve(new Error(`FreeHand exited (${code ?? "signal"}). Check the pinned FreeHand revision and Python environment.`)))
    })
    this.closed.then(error => { this.exit.abort(error); bridge.close() })
    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
    this.peer = new ClientSideConnection(() => ({
      sessionUpdate: async ({ sessionId, update }) => {
        if (sessionId === this.id) this.update?.(update)
      },
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    }), stream)
  }

  async wait(request) {
    const { signal } = this.exit
    signal.throwIfAborted()
    let onExit
    const exited = new Promise((_, reject) => {
      onExit = () => reject(signal.reason)
      signal.addEventListener("abort", onExit, { once: true })
    })
    try {
      return await Promise.race([request, exited])
    } finally {
      signal.removeEventListener("abort", onExit)
    }
  }

  async open(saved) {
    const hello = await this.wait(this.peer.initialize({ protocolVersion: 1, clientCapabilities: {} }))
    if (hello.protocolVersion !== 1) throw new Error("FreeHand must support ACP version 1.")
    const location = { cwd: this.directory, mcpServers: [this.bridge.descriptor] }
    if (saved) {
      if (saved.directory !== this.directory) throw new Error("FreeHand session belongs to a different directory.")
      await this.wait(this.peer.loadSession({ ...location, sessionId: saved.id }))
      this.id = saved.id
    } else {
      this.id = (await this.wait(this.peer.newSession(location))).sessionId
    }
  }

  async prompt(blocks, signal, update) {
    signal.throwIfAborted()
    this.update = update
    let deadline
    const cancel = () => {
      deadline = setTimeout(() => this.close(), 5000)
      this.peer.cancel({ sessionId: this.id }).catch(() => this.close())
    }
    signal.addEventListener("abort", cancel, { once: true })
    try {
      return await this.wait(this.peer.prompt({ sessionId: this.id, prompt: blocks }))
    } catch (error) {
      throw this.guardError ?? error
    } finally {
      this.update = undefined
      clearTimeout(deadline)
      signal.removeEventListener("abort", cancel)
    }
  }

  close() {
    if (this.closing) return
    this.closing = true
    this.child.stdin.end() // ACP EOF lets FreeHand cancel commands and flush the transcript.
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 5000)
    timer.unref()
    this.closed.then(() => clearTimeout(timer))
  }
}
