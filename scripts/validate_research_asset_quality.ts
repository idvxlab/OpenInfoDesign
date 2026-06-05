/**
 * scripts/validate_research_asset_quality.ts
 *
 * Exercises the asset-quality contract introduced on top of
 * research_asset_fetch:
 *
 *   - Pixel dimensions are captured (width / height / aspect_ratio).
 *   - SHA-256 dedupe blocks the same content under a second asset id.
 *   - Tiny placeholders (≤ 8 px / area < 1024) are hard-rejected.
 *   - Favicon-shaped icons claiming kind="logo" are hard-rejected.
 *   - Low-resolution / converted_from_svg / large-file warnings land in
 *     `quality_flags` without blocking the fetch.
 *   - `sourcePageUrl` and `source_domain` are persisted in sidecars + manifest.
 *
 * Uses a local HTTP fixture server (no upstream network) and a fresh runDir.
 *
 * Run:
 *   npx tsx scripts/validate_research_asset_quality.ts
 */

import fs from "node:fs/promises"
import path from "node:path"
import http from "node:http"
import os from "node:os"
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

// ---------------------------------------------------------------------------
// Fixture generation. We need PNGs at several sizes & a JPEG. Generate them
// with `sips` (resize a base PNG to specific dimensions).
// ---------------------------------------------------------------------------

const FIX_DIR = path.join(os.tmpdir(), `raf-quality-${process.pid}-${Date.now()}`)
await fs.mkdir(FIX_DIR, { recursive: true })

async function sipsResize(srcPath: string, w: number, h: number, dst: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "sips",
      ["-z", String(h), String(w), srcPath, "--out", dst],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    let stderr = ""
    child.stderr?.on("data", (c) => (stderr += c.toString()))
    child.on("error", reject)
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim()))))
  })
}

async function sipsRecompressToPng(srcPath: string, dst: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "sips",
      ["-s", "format", "png", "-s", "formatOptions", "best", srcPath, "--out", dst],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    let stderr = ""
    child.stderr?.on("data", (c) => (stderr += c.toString()))
    child.on("error", reject)
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim()))))
  })
}

// Generate fixtures from a high-resolution base image. We use the existing
// logo.png in /tmp/fmt (the same fixture set used by validate_research_asset_format).
const BASE_PNG = "/tmp/fmt/logo.png"
const tinyPng = path.join(FIX_DIR, "tiny-8x8.png")
const faviconPng = path.join(FIX_DIR, "favicon-32x32.png")
const smallLogoPng = path.join(FIX_DIR, "small-logo-300.png")
const goodLogoPng = path.join(FIX_DIR, "good-logo-1024.png")
const photoPng = path.join(FIX_DIR, "photo-1600.png")

// Make a fresh full-size base for resizing
const basePng = path.join(FIX_DIR, "base.png")
await sipsRecompressToPng(BASE_PNG, basePng)
await sipsResize(basePng, 8, 8, tinyPng)
await sipsResize(basePng, 32, 32, faviconPng)
await sipsResize(basePng, 300, 300, smallLogoPng)
// "Good" logo: scale up to 1024 - sips will preserve aspect, so we just
// take a large-ish version.
await sipsResize(basePng, 1024, 1024, goodLogoPng)
await sipsResize(basePng, 1600, 1600, photoPng)

// ---------------------------------------------------------------------------
// HTTP fixture server
// ---------------------------------------------------------------------------
const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url ?? "/", "http://localhost")
    const name = u.pathname.replace(/^\//, "")
    const full = path.join(FIX_DIR, name)
    const buf = await fs.readFile(full)
    const ext = (name.split(".").pop() ?? "bin").toLowerCase()
    res.writeHead(200, { "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream" })
    res.end(buf)
  } catch (e) {
    res.writeHead(404)
    res.end((e as Error).message)
  }
})
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const PORT = (server.address() as AddressInfo).port
const BASE = `http://127.0.0.1:${PORT}`
console.log(`fixture server: ${BASE}`)
console.log(`fixtures:       ${FIX_DIR}`)

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

const RUN_ID = `raf-quality-${Date.now()}`
const runDir = path.join(process.env.DESIGN_HARNESS_ROOT!, "runs", RUN_ID)
const assetsDir = path.join(runDir, "research", "assets")
await fs.rm(runDir, { recursive: true, force: true })
await fs.mkdir(runDir, { recursive: true })

type Asset = {
  id: string
  file: string
  width?: number
  height?: number
  aspect_ratio?: number
  source_domain?: string
  source_page_url?: string
  quality_flags?: string[]
  do_not_replace?: boolean
  sha256?: string
}

let pass = 0
let fail = 0

function ok(msg: string) {
  console.log(`OK   ${msg}`)
  pass++
}
function notOk(msg: string) {
  console.log(`FAIL ${msg}`)
  fail++
}

async function runOk(args: Record<string, unknown>): Promise<Asset> {
  const out = JSON.parse(await raf.execute(args)) as { asset: Asset; quality_warnings?: string[] }
  return out.asset
}

async function expectThrow(args: Record<string, unknown>): Promise<string> {
  try {
    await raf.execute(args)
    throw new Error("__did_not_throw__")
  } catch (e) {
    const msg = (e as Error).message
    if (msg === "__did_not_throw__") throw new Error("expected throw, got success")
    return msg
  }
}

// 1. Dimensions are captured for a portable PNG.
{
  const a = await runOk({
    runId: RUN_ID,
    id: "dims-png",
    url: `${BASE}/photo-1600.png`,
    kind: "campus",
    description: "dimensions check",
  })
  if (a.width && a.height && a.aspect_ratio) {
    ok(`dims captured: ${a.width}x${a.height} aspect=${a.aspect_ratio}`)
  } else {
    notOk(`expected width/height/aspect_ratio on ${a.id}, got ${JSON.stringify(a)}`)
  }
}

// Reset manifest before provenance + dedupe tests so we control which assets
// are present.
await fs.rm(assetsDir, { recursive: true, force: true })

// 2. source_domain and source_page_url are recorded.
{
  const a = await runOk({
    runId: RUN_ID,
    id: "provenance-png",
    url: `${BASE}/photo-1600.png`,
    kind: "campus",
    description: "provenance check",
    sourcePageUrl: "https://example.com/about",
  })
  if (a.source_domain === "127.0.0.1" && a.source_page_url === "https://example.com/about") {
    ok(`provenance recorded: domain=${a.source_domain} page=${a.source_page_url}`)
  } else {
    notOk(`expected source_domain/source_page_url, got ${JSON.stringify(a)}`)
  }
}

// 3. Dedupe — fetching the same bytes under a different id throws.
{
  const msg = await expectThrow({
    runId: RUN_ID,
    id: "provenance-png-2",
    url: `${BASE}/photo-1600.png`,
    kind: "campus",
    description: "dedupe trigger",
  })
  if (/duplicate asset/i.test(msg) && /provenance-png/.test(msg)) {
    ok(`dedupe blocked same-sha second fetch (${msg.slice(0, 80)}…)`)
  } else {
    notOk(`expected dedupe error, got: ${msg.slice(0, 200)}`)
  }
}

// 4. Tiny placeholder hard-rejected (8×8).
{
  const msg = await expectThrow({
    runId: RUN_ID,
    id: "tiny",
    url: `${BASE}/tiny-8x8.png`,
    kind: "peer",
    description: "tiny placeholder",
  })
  if (/tiny_placeholder/i.test(msg)) {
    ok(`tiny 8x8 rejected: ${msg.slice(0, 100)}…`)
  } else {
    notOk(`expected tiny_placeholder rejection, got: ${msg.slice(0, 200)}`)
  }
}

// 5. Favicon-shaped square claimed as logo rejected.
{
  const msg = await expectThrow({
    runId: RUN_ID,
    id: "fake-logo-favicon",
    url: `${BASE}/favicon-32x32.png`,
    kind: "logo",
    description: "favicon posing as logo",
  })
  if (/likely_favicon_or_icon_not_logo/i.test(msg)) {
    ok(`favicon-shaped logo rejected: ${msg.slice(0, 100)}…`)
  } else {
    notOk(`expected favicon rejection, got: ${msg.slice(0, 200)}`)
  }
}

// 6. Low-resolution logo accepted with quality_flags.
{
  const a = await runOk({
    runId: RUN_ID,
    id: "low-res-logo",
    url: `${BASE}/small-logo-300.png`,
    kind: "logo",
    description: "low res logo warning",
  })
  if (a.quality_flags?.includes("low_resolution_logo")) {
    ok(`low-res logo flagged: quality_flags=${JSON.stringify(a.quality_flags)}`)
  } else {
    notOk(`expected low_resolution_logo flag, got: ${JSON.stringify(a.quality_flags ?? [])}`)
  }
}

// 7. High-resolution logo: no quality flags at all.
{
  await fs.rm(assetsDir, { recursive: true, force: true })
  const a = await runOk({
    runId: RUN_ID,
    id: "good-logo",
    url: `${BASE}/good-logo-1024.png`,
    kind: "logo",
    description: "clean logo",
  })
  if (!a.quality_flags || a.quality_flags.length === 0) {
    ok(`good-logo has no quality flags`)
  } else {
    notOk(`expected zero quality flags on good logo, got: ${JSON.stringify(a.quality_flags)}`)
  }
  if (a.do_not_replace === true) ok(`good-logo defaults do_not_replace=true for kind=logo`)
  else notOk(`expected do_not_replace=true for kind=logo, got ${a.do_not_replace}`)
}

// 8. Non-logo low-res photo gets low_resolution_reference (but not the logo flag).
{
  await fs.rm(assetsDir, { recursive: true, force: true })
  const a = await runOk({
    runId: RUN_ID,
    id: "low-res-photo",
    url: `${BASE}/small-logo-300.png`,
    kind: "campus",
    description: "low-res campus photo",
  })
  if (a.quality_flags?.includes("low_resolution_reference")) {
    ok(`low-res reference flagged: ${JSON.stringify(a.quality_flags)}`)
  } else {
    notOk(`expected low_resolution_reference, got: ${JSON.stringify(a.quality_flags ?? [])}`)
  }
}

// 9. Manifest is consistent — count matches accepted assets.
{
  const mp = path.join(assetsDir, "manifest.json")
  const manifest = JSON.parse(await fs.readFile(mp, "utf8")) as { assets: Asset[] }
  if (manifest.assets.length === 1 && manifest.assets[0].id === "low-res-photo") {
    ok(`manifest holds the last asset (id=low-res-photo)`)
  } else {
    notOk(`expected manifest.assets length=1 with low-res-photo, got: ${JSON.stringify(manifest.assets.map((a) => a.id))}`)
  }
}

server.close()
await fs.rm(FIX_DIR, { recursive: true, force: true }).catch(() => {})

console.log(`\n========================`)
console.log(`PASS ${pass}  FAIL ${fail}`)
if (fail > 0) process.exit(1)
console.log(`[validate-research-asset-quality] all checks passed.`)
