import { fullScan } from "./opf.js"
import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { randomBytes } from "node:crypto"
import { access, readFile } from "node:fs/promises"

export async function createGuard(directory, root, storage, sessionID) {
  const source = root ?? join(homedir(), ".config/opencode/plugins/opencode-vibeguard")
  const load = name => import(pathToFileURL(join(source, "src", name + ".js")).href)
  let modules
  try {
    modules = await Promise.all(["config", "patterns", "session", "engine", "restore"].map(load))
  } catch {
    throw new Error("Cannot load VibeGuard. Set the FreeHand plugin's vibeGuardPath to its installed directory.")
  }
  const [configModule, patternsModule, sessions, engine, restoration] = modules
  // loadConfig silently skips invalid JSON. Reject a broken higher-precedence config.
  let requestedOPF = false
  for (const file of configModule.getConfigCandidates(directory)) {
    try { await access(file) } catch (error) { if (error.code === "ENOENT") continue; throw error }
    requestedOPF = Boolean(JSON.parse(await readFile(file, "utf8")).opf?.enabled)
    break
  }
  const config = await configModule.loadConfig(directory)
  if (!config.enabled) throw new Error("FreeHand requires an enabled VibeGuard configuration.")
  const patterns = patternsModule.buildPatternSet(config.patterns)
  const key = "guard-seed/" + sessionID
  let seed = await storage.get(key)
  if (!seed) {
    seed = randomBytes(32).toString("base64")
    await storage.set(key, seed)
  }
  const session = new sessions.PlaceholderSession({ ...config, secret: Buffer.from(seed, "base64") })
  let scan
  if (requestedOPF) {
    if (!config.opf?.enabled) throw new Error("This VibeGuard installation cannot load the configured OPF policy.")
    const probe = new sessions.PlaceholderSession(config)
    const clean = engine.redactText("probe", { keywords: [], regex: [], exclude: new Set() }, probe,
      [{ start: 0, end: 5, label: "TEST" }]).text
    if (clean === "probe") throw new Error("This VibeGuard installation cannot apply OPF results.")
    const { OpfClient } = await load("opf")
    scan = fullScan(config.opf, new OpfClient(config.opf, { debug: false }))
  }
  return async (operation, values) => {
    if (!Array.isArray(values) || !values.every(s => typeof s === "string")) throw new Error("Invalid guard request.")
    if (operation === "blocked") throw new Error(values[0])
    if (operation === "restore") return values.map(text => {
      for (const [placeholder] of text.matchAll(sessions.getPlaceholderRegex(session.prefix))) {
        if (session.lookup(placeholder) === undefined) throw new Error("Cannot restore an unknown VibeGuard placeholder.")
      }
      return restoration.restoreText(text, session)
    })
    if (operation !== "inspect") throw new Error("Unknown guard operation.")
    const unique = [...new Set(values)]
    const spans = scan ? await scan(unique) : []
    const safe = new Map(unique.map((text, i) => [text, engine.redactText(text, patterns, session, spans[i]).text]))
    return values.map(s => safe.get(s))
  }
}
