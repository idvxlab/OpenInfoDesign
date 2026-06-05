/**
 * scripts/validate_research_asset_validate.ts
 *
 * Exercises research_asset_validate against a manifest that contains:
 *
 *   - a good logo asset
 *   - a low-resolution photo
 *   - a missing-on-disk asset
 *   - a duplicate-SHA pair
 *
 * Validates that validation.json is produced, the summary counts are correct,
 * and `ready` is false when errors are present.
 *
 * Run:
 *   npx tsx scripts/validate_research_asset_validate.ts
 */

import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import http from "node:http"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { AddressInfo } from "node:net"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)
process.env.DESIGN_HARNESS_ROOT = process.env.DESIGN_HARNESS_ROOT ?? ".design-harness"

type Tool = { execute: (args: Record<string, unknown>) => Promise<string> }
const raf = (
  (await import(path.join(ROOT, ".opencode/tools/research_asset_fetch.ts"))) as { default: Tool }
).default
const rav = (
  (await import(path.join(ROOT, ".opencode/tools/research_asset_validate.ts"))) as { default: Tool }
).default

// ---------------------------------------------------------------------------
// Generate fixtures
// ---------------------------------------------------------------------------

const FIX_DIR = path.join(os.tmpdir(), `rav-${process.pid}-${Date.now()}`)
await fs.mkdir(FIX_DIR, { recursive: true })

async function sips(args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("sips", args, { stdio: ["ignore", "pipe", "pipe"] })
    let stderr = ""
    child.stderr?.on("data", (c) => (stderr += c.toString()))
    child.on("error", reject)
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim()))))
  })
}

const goodLogo = path.join(FIX_DIR, "logo-1024.png")
const lowResPhoto = path.join(FIX_DIR, "photo-300.png")
await sips(["-s", "format", "png", "/tmp/fmt/logo.png", "--out", goodLogo])
await sips(["-Z", "1024", goodLogo])
await sips(["-s", "format", "png", "/tmp/fmt/logo.png", "--out", lowResPhoto])
await sips(["-Z", "300", lowResPhoto])

const MIME_BY_EXT: Record<string, string> = { png: "image/png" }
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url ?? "/", "http://localhost")
    const name = u.pathname.replace(/^\//, "")
    const full = path.join(FIX_DIR, name)
    const buf = await fs.readFile(full)
    res.writeHead(200, { "content-type": MIME_BY_EXT[name.split(".").pop() ?? "bin"] ?? "application/octet-stream" })
    res.end(buf)
  } catch {
    res.writeHead(404)
    res.end()
  }
})
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const PORT = (server.address() as AddressInfo).port
const BASE = `http://127.0.0.1:${PORT}`

// ---------------------------------------------------------------------------
// Build a run-scoped manifest
// ---------------------------------------------------------------------------

const RUN_ID = `rav-${Date.now()}`
const runDir = path.join(process.env.DESIGN_HARNESS_ROOT!, "runs", RUN_ID)
const assetsDir = path.join(runDir, "research", "assets")
await fs.rm(runDir, { recursive: true, force: true })
await fs.mkdir(runDir, { recursive: true })

// 1. Real good logo via research_asset_fetch (lays down manifest+sidecar)
await raf.execute({
  runId: RUN_ID,
  id: "official-logo",
  url: `${BASE}/logo-1024.png`,
  kind: "logo",
  description: "good official logo",
})

// 2. Real low-res reference photo (will land with quality_flags=[low_resolution_reference])
await raf.execute({
  runId: RUN_ID,
  id: "campus-1",
  url: `${BASE}/photo-300.png`,
  kind: "campus",
  description: "low-res campus photo",
})

// 3. Manually inject a "missing-file" entry into manifest.
const manifestPath = path.join(assetsDir, "manifest.json")
type ManifestShape = { runId: string; assets: Array<Record<string, unknown>>; updated_at: string }
const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as ManifestShape
manifest.assets.push({
  id: "ghost",
  file: "ghost.png",
  source_url: "https://example.com/ghost.png",
  kind: "peer",
  do_not_replace: false,
  allowed_for_edit: true,
  license_note: "",
  retrieved_at: new Date().toISOString(),
  sha256: "deadbeef".repeat(8),
  bytes: 12345,
  mime: "image/png",
})

// 4. Manually inject a duplicate-SHA entry. Use the official-logo's sha
// under a different id to trip the duplicate_sha check.
const officialEntry = manifest.assets.find((a) => a.id === "official-logo") as Record<string, unknown>
const officialSha = officialEntry.sha256 as string
const officialFile = officialEntry.file as string
// Copy the file under a new name so the SHA is identical on disk too.
const dupePath = path.join(assetsDir, "dupe.png")
await fs.copyFile(path.join(assetsDir, officialFile), dupePath)
manifest.assets.push({
  id: "dupe",
  file: "dupe.png",
  source_url: "https://example.com/dupe.png",
  kind: "peer",
  do_not_replace: false,
  allowed_for_edit: true,
  license_note: "",
  retrieved_at: new Date().toISOString(),
  sha256: officialSha,
  bytes: (officialEntry.bytes as number) ?? 0,
  mime: "image/png",
})

await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8")

// ---------------------------------------------------------------------------
// Run validation
// ---------------------------------------------------------------------------
const out = JSON.parse(await rav.execute({ runId: RUN_ID })) as {
  ok: boolean
  ready: boolean
  ready_reasons: string[]
  summary: {
    total_assets: number
    usable_assets: number
    flagged_assets: number
    missing_files: number
    duplicates: number
    logo_count: number
    protected_count: number
    by_kind: Record<string, number>
  }
  errors: number
  warnings: number
}

let pass = 0
let fail = 0
const ok = (m: string) => { console.log(`OK   ${m}`); pass++ }
const notOk = (m: string) => { console.log(`FAIL ${m}`); fail++ }

if (out.summary.total_assets === 4) ok(`total_assets=4`)
else notOk(`expected total_assets=4, got ${out.summary.total_assets}`)

if (out.summary.missing_files === 1) ok(`missing_files=1 (ghost)`)
else notOk(`expected missing_files=1, got ${out.summary.missing_files}`)

if (out.summary.duplicates === 1) ok(`duplicates=1 (dupe vs official-logo)`)
else notOk(`expected duplicates=1, got ${out.summary.duplicates}`)

if (out.summary.logo_count === 1) ok(`logo_count=1`)
else notOk(`expected logo_count=1, got ${out.summary.logo_count}`)

if (out.summary.protected_count === 1) ok(`protected_count=1 (logo defaults to do_not_replace)`)
else notOk(`expected protected_count=1, got ${out.summary.protected_count}`)

if (out.summary.flagged_assets === 1) ok(`flagged_assets=1 (low_resolution_reference)`)
else notOk(`expected flagged_assets=1, got ${out.summary.flagged_assets}`)

if (out.summary.usable_assets === 2) ok(`usable_assets=2 (official-logo + campus-1)`)
else notOk(`expected usable_assets=2, got ${out.summary.usable_assets}`)

if (out.ready === false) ok(`ready=false because of errors and < 4 usable`)
else notOk(`expected ready=false, got ${out.ready}`)

if (out.ready_reasons.some((r) => /usable_assets/.test(r))) {
  ok(`ready_reasons includes usable_assets shortfall`)
} else {
  notOk(`expected ready_reasons to mention usable_assets shortfall, got ${JSON.stringify(out.ready_reasons)}`)
}

if (out.errors >= 2) ok(`errors=${out.errors} (≥ 2: missing + duplicate)`)
else notOk(`expected ≥ 2 errors, got ${out.errors}`)

// Verify the validation.json file landed.
const valPath = path.join(assetsDir, "validation.json")
const val = JSON.parse(await fs.readFile(valPath, "utf8")) as {
  ready: boolean
  issues: Array<{ asset_id: string; code: string; severity: string }>
}
if (val.issues.some((i) => i.code === "missing_file" && i.asset_id === "ghost")) {
  ok(`validation.json includes missing_file issue on ghost`)
} else {
  notOk(`validation.json missing the ghost missing_file issue`)
}
if (val.issues.some((i) => i.code === "duplicate_sha" && i.asset_id === "dupe")) {
  ok(`validation.json includes duplicate_sha issue on dupe`)
} else {
  notOk(`validation.json missing the duplicate_sha issue on dupe`)
}

// Now show the happy path: clear bad entries, add 3 more good assets so we
// can satisfy ready=true.
manifest.assets = manifest.assets.filter((a) => a.id !== "ghost" && a.id !== "dupe")
await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8")
await fs.unlink(dupePath).catch(() => {})

// Add 3 more distinct usable assets by mutating bytes (different SHA).
for (let i = 0; i < 3; i++) {
  const fn = path.join(FIX_DIR, `extra-${i}.png`)
  await sips(["-s", "format", "png", "/tmp/fmt/logo.png", "--out", fn])
  await sips(["-Z", String(1024 + (i + 1)), fn]) // different size → different bytes
  await raf.execute({
    runId: RUN_ID,
    id: `extra-${i}`,
    url: `${BASE}/extra-${i}.png`,
    kind: "campus",
    description: `extra ${i}`,
  })
}

const out2 = JSON.parse(await rav.execute({ runId: RUN_ID })) as { ready: boolean; ready_reasons: string[]; summary: { usable_assets: number; logo_count: number } }
if (out2.ready === true) {
  ok(`happy path: ready=true after fixing manifest (usable=${out2.summary.usable_assets}, logo=${out2.summary.logo_count})`)
} else {
  notOk(`expected ready=true on happy path, got ready=${out2.ready}, reasons=${JSON.stringify(out2.ready_reasons)}`)
}

server.close()
await fs.rm(FIX_DIR, { recursive: true, force: true }).catch(() => {})

console.log(`\n========================`)
console.log(`PASS ${pass}  FAIL ${fail}`)
if (fail > 0) process.exit(1)
console.log(`[validate-research-asset-validate] all checks passed.`)
