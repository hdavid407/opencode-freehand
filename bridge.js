import http from "node:http"
import { randomBytes } from "node:crypto"

const string = { type: "string" }
function tool(name, description, properties = {}) {
  return { name, description, inputSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false } }
}
const tools = [
  tool("list_skills", "List skills available in this OpenCode chat."),
  tool("read_skill", "Load one OpenCode skill by ID.", { id: string }),
  tool("list_tools", "List the OpenCode tools available to this chat, including plugin and MCP tools."),
  tool("search_tools", "Search the OpenCode Code Mode catalog for plugin and MCP tools. Use a returned signature via call_tool with name execute and input {code}.", { query: string }),
  tool("describe_tool", "Get the input schema of one OpenCode tool.", { name: string }),
  tool("call_tool", "Run an OpenCode tool with its normal permissions.", { name: string, input: { type: "object" } }),
]

// One authenticated loopback endpoint per worker. Registry and tool arguments
// are fetched by FreeHand on demand and never inserted into the user's message.
export async function openBridge(getTurn, listSkills) {
  const token = randomBytes(32).toString("hex")
  async function dispatch(method, params) {
    if (method === "initialize") return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "opencode", version: "1" } }
    if (method === "ping") return {}
    if (method === "tools/list") return { tools }
    if (method !== "tools/call") throw new Error("Unsupported MCP method.")
    const turn = getTurn()
    if (!turn || turn.abort.signal.aborted) throw new Error("There is no active FreeHand turn.")
    const args = params.arguments ?? {}
    let value
    switch (params.name) {
      case "list_skills":
        value = (await listSkills()).data.map(({ id, name, description }) => ({ id, name, description }))
        break
      case "read_skill":
        value = await turn.call("skill", { id: args.id })
        break
      case "list_tools":
        value = [...turn.tools.keys()]
        break
      case "search_tools":
        if (typeof args.query !== "string") throw new Error("A search query is required.")
        value = await turn.call("execute", { code: "return search({query:" + JSON.stringify(args.query) + "})" })
        break
      case "describe_tool":
        value = turn.tools.get(args.name)
        if (!value) throw new Error("This tool is unavailable in the active chat.")
        break
      case "call_tool":
        value = await turn.call(args.name, args.input)
        break
      default: throw new Error("Unknown bridge tool.")
    }
    return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] }
  }
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp" || req.headers.authorization !== "Bearer " + token || req.headers.origin) {
      res.writeHead(403).end()
      return
    }
    let id
    try {
      let bytes = 0
      const chunks = []
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 1024 * 1024) { res.writeHead(413).end(); return }
        chunks.push(chunk)
      }
      const message = JSON.parse(Buffer.concat(chunks))
      id = message.id
      if (id == null) { res.writeHead(202).end(); return }
      const turn = getTurn()
      const before = turn?.pending
      const response = dispatch(message.method, message.params ?? {})
      const pending = turn?.pending
      if (pending && pending !== before) {
        res.once("close", () => {
          if (!res.writableEnded && turn.pending === pending) turn.stop()
        })
      }
      const result = await response.catch(error => {
        if (message.method !== "tools/call") throw error
        return { isError: true, content: [{ type: "text", text: error.message }] }
      })
      res.setHeader("Content-Type", "application/json")
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }))
    } catch (error) {
      res.setHeader("Content-Type", "application/json")
      res.end(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code: -32603, message: error.message } }))
    }
  })
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  return {
    descriptor: { name: "opencode", type: "http", url: `http://127.0.0.1:${server.address().port}/mcp`,
      headers: [{ name: "Authorization", value: "Bearer " + token }] },
    close() { server.close(); server.closeAllConnections() },
  }
}
