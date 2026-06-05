/**
 * scripts/validate_research_fetch.ts
 *
 * Validates research_fetch:
 *   - Records evidence entries with a stable id.
 *   - With `cacheText: true`, fetches the URL and persists the body to
 *     research/sources/<id>.txt with content_sha256 + content_bytes.
 *   - Skips caching for non-text content types.
 *   - Records cache_error on fetch failure without losing the citation.
 *   - implies_existing_asset flips existing_brand_assets_found and appends to
 *     existing_brand_assets[].
 *
 * Run:
 *   npx tsx scripts/validate_research_fetch.ts
 */

import fs from "node:fs/promises"
import path from "node:path"
import http from "node:http"
import { fileURLToPath } from "node:url"
import { AddressInfo } from "node:net"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)
process.env.DESIGN_HARNESS_ROOT = process.env.DESIGN_HARNESS_ROOT ?? ".design-harness"

type Tool = { execute: (args: Record<string, unknown>) => Promise<string> }
const rf = (
  (await import(path.join(ROOT, ".opencode/tools/research_fetch.ts"))) as { default: Tool }
).default

const PAGE_HTML = `<!doctype html>
<html><head><title>Test</title></head><body><p>正文</p></body></html>`

const server = http.createServer((req, res) => {
  const u = new URL(req.url ?? "/", "http://localhost")
  if (u.pathname === "/" || u.pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end(PAGE_HTML)
    return
  }
  if (u.pathname === "/json") {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, target: "上海创智学院" }))
    return
  }
  if (u.pathname === "/binary") {
    res.writeHead(200, { "content-type": "image/png" })
    res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const PORT = (server.address() as AddressInfo).port
const BASE = `http://127.0.0.1:${PORT}`

const RUN_ID = `rf-${Date.now()}`
const runDir = path.join(process.env.DESIGN_HARNESS_ROOT!, "runs", RUN_ID)
await fs.rm(runDir, { recursive: true, force: true })
await fs.mkdir(runDir, { recursive: true })

let pass = 0
let fail = 0
const ok = (m: string) => { console.log(`OK   ${m}`); pass++ }
const notOk = (m: string) => { console.log(`FAIL ${m}`); fail++ }

// 1. Plain citation (no cache).
{
  const out = JSON.parse(await rf.execute({
    runId: RUN_ID,
    title: "Plain citation",
    url: `${BASE}/`,
    kind: "homepage",
    notes: "Test note 1",
  })) as { ok: boolean; source_id: string; total_sources: number }
  if (out.ok && out.source_id && out.total_sources === 1) {
    ok(`plain citation persisted (source_id=${out.source_id.slice(0, 8)}…)`)
  } else {
    notOk(`plain citation failed, got ${JSON.stringify(out)}`)
  }
}

// 2. cacheText=true on HTML page persists body + content_sha256.
{
  const out = JSON.parse(await rf.execute({
    runId: RUN_ID,
    title: "Cached HTML",
    url: `${BASE}/`,
    kind: "homepage",
    notes: "should cache HTML",
    cacheText: true,
  })) as { ok: boolean; source_id: string; cache?: Record<string, unknown> }
  const cachePath = path.join(runDir, "research", "sources", `${out.source_id}.txt`)
  const exists = await fs.access(cachePath).then(() => true).catch(() => false)
  if (
    exists &&
    out.cache?.content_sha256 &&
    typeof out.cache.content_bytes === "number" &&
    out.cache.content_type === "text/html; charset=utf-8" &&
    out.cache.status === 200
  ) {
    const body = await fs.readFile(cachePath, "utf8")
    if (body.includes("正文")) {
      ok(`HTML cached to ${path.relative(runDir, cachePath)} with content_sha256 and content_bytes`)
    } else {
      notOk(`cached body missing expected '正文'`)
    }
  } else {
    notOk(`expected cached HTML with sha256/bytes/content_type, got ${JSON.stringify(out.cache)}`)
  }
}

// 3. cacheText=true on JSON page also caches.
{
  const out = JSON.parse(await rf.execute({
    runId: RUN_ID,
    title: "Cached JSON",
    url: `${BASE}/json`,
    kind: "spec",
    notes: "should cache JSON",
    cacheText: true,
  })) as { source_id: string; cache?: Record<string, unknown> }
  if (out.cache?.content_sha256) {
    ok(`JSON cached with content_sha256=${(out.cache.content_sha256 as string).slice(0, 12)}…`)
  } else {
    notOk(`expected JSON to be cached, got ${JSON.stringify(out.cache)}`)
  }
}

// 4. cacheText=true on binary content does NOT cache, but still records evidence.
{
  const out = JSON.parse(await rf.execute({
    runId: RUN_ID,
    title: "Binary skipped",
    url: `${BASE}/binary`,
    kind: "other",
    notes: "should skip caching",
    cacheText: true,
  })) as { source_id: string; cache?: Record<string, unknown> }
  if (out.cache?.cache_skipped) {
    ok(`binary content skipped: ${out.cache.cache_skipped}`)
  } else {
    notOk(`expected cache_skipped for binary content, got ${JSON.stringify(out.cache)}`)
  }
}

// 5. cacheText=true on unreachable URL records cache_error but still records citation.
{
  const out = JSON.parse(await rf.execute({
    runId: RUN_ID,
    title: "Unreachable",
    url: "http://127.0.0.1:1/never-listens-here",
    kind: "other",
    notes: "unreachable",
    cacheText: true,
  })) as { ok: boolean; source_id: string; cache?: Record<string, unknown> }
  if (out.ok && out.cache?.cache_error) {
    ok(`unreachable URL: citation persisted, cache_error recorded (${(out.cache.cache_error as string).slice(0, 60)}…)`)
  } else {
    notOk(`expected ok=true + cache_error, got ${JSON.stringify(out)}`)
  }
}

// 6. implies_existing_asset extends existing_brand_assets[].
{
  await rf.execute({
    runId: RUN_ID,
    title: "Brand confirmation",
    url: `${BASE}/`,
    kind: "homepage",
    notes: "logo found",
    implies_existing_asset: true,
    asset_kind: "logo",
    asset_description: "Top-left wordmark logo",
    duplication_risk: "high",
  })
  const evidence = JSON.parse(
    await fs.readFile(path.join(runDir, "research", "evidence.json"), "utf8"),
  ) as { existing_brand_assets_found: boolean; existing_brand_assets: Array<{ kind: string }> }
  if (evidence.existing_brand_assets_found && evidence.existing_brand_assets.some((a) => a.kind === "logo")) {
    ok(`implies_existing_asset → existing_brand_assets_found=true + brand asset row appended`)
  } else {
    notOk(`expected brand asset to be appended, got ${JSON.stringify(evidence)}`)
  }
}

server.close()

console.log(`\n========================`)
console.log(`PASS ${pass}  FAIL ${fail}`)
if (fail > 0) process.exit(1)
console.log(`[validate-research-fetch] all checks passed.`)
