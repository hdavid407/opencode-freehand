// The plugin's convenience client normally accepts partial scans. Read the
// sidecar's coverage fields so incomplete results can never enter our cache.
export function fullScan(config, client) {
  const cache = new Map()
  const width = Math.max(1, Math.floor(Math.min(config.maxChars, config.batchMaxChars)))
  const step = width - Math.min(128, Math.floor(width / 4))
  return async texts => {
    const result = texts.map(() => [])
    const chunks = new Map()
    for (const [index, text] of texts.entries()) {
      for (let start = 0; start < text.length; start += step) {
        const chunk = text.slice(start, start + width)
        if (!chunks.has(chunk)) chunks.set(chunk, [])
        chunks.get(chunk).push({ index, start })
        if (start + width >= text.length) break
      }
    }

    function apply(chunk, spans) {
      for (const { index, start } of chunks.get(chunk)) {
        for (const span of spans) result[index].push({ ...span, start: span.start + start, end: span.end + start })
      }
    }
    const missing = []
    for (const chunk of chunks.keys()) {
      const cached = cache.get(chunk)
      if (cached && cached.until > Date.now()) apply(chunk, cached.spans)
      else missing.push(chunk)
    }
    for (let i = 0; i < missing.length;) {
      const batch = [missing[i++]]
      let size = batch[0].length
      while (i < missing.length && batch.length < 32 && size + missing[i].length <= config.batchMaxChars) {
        size += missing[i].length
        batch.push(missing[i++])
      }
      if (client.state !== "ok") await client.ensureStarted()
      const response = await fetch(client.endpoint("/redact-batch"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ texts: batch, categories: config.categories }),
        signal: AbortSignal.timeout(config.timeoutMs),
      }).catch(() => undefined)
      if (!response?.ok) {
        client.state = "down"
        throw new Error("VibeGuard OPF is unavailable. The model request was blocked.")
      }
      const { results } = await response.json()
      if (results?.length !== batch.length) throw new Error("Incomplete VibeGuard OPF batch.")
      for (const [j, chunk] of batch.entries()) {
        const r = results[j]
        if (!r || r.truncated !== false || r.unmapped !== 0 || r.chars !== chunk.length ||
            !Array.isArray(r.spans) || r.spans.some(s => !s?.label || !Number.isInteger(s.start) ||
              !Number.isInteger(s.end) || s.start < 0 || s.start >= s.end || s.end > chunk.length)) {
          throw new Error("VibeGuard OPF returned incomplete coverage. The model request was blocked.")
        }
        apply(chunk, r.spans)
        cache.set(chunk, { spans: r.spans, until: Date.now() + config.cacheTtlMs })
        if (cache.size > 2000) cache.delete(cache.keys().next().value)
      }
    }
    return result
  }
}
