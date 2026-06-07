/**
 * scripts/test-edit.ts — Quick smoke test for image_edit.
 *
 * Tests both providers defined in .env:
 *   1. gpt-image-2  →  DESIGN_IMAGE_EDIT_ENDPOINT (multipart/form-data)
 *   2. gemini-3-pro-image-preview  →  DESIGN_IMAGE_REMOTE_ENDPOINT (JSON + data-URI)
 *
 * A small 64×64 solid-blue PNG is generated in-memory as the reference image
 * so the test needs no pre-existing file on disk.
 *
 * Run:
 *   npx tsx scripts/test-edit.ts
 *   npx tsx scripts/test-edit.ts gpt      # gpt-image-2 only
 *   npx tsx scripts/test-edit.ts gemini   # gemini only
 *   npx tsx scripts/test-edit.ts /path/to/ref.png   # custom reference image
 */

import fs from "node:fs/promises"
import fsSync from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)

// --- load .env ---
const raw = fsSync.readFileSync(path.join(ROOT, ".env"), "utf8")
for (const line of raw.split(/\r?\n/)) {
  const t = line.trim()
  if (!t || t.startsWith("#")) continue
  const eq = t.indexOf("=")
  if (eq < 0) continue
  const k = t.slice(0, eq).trim()
  let v = t.slice(eq + 1).trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
  if (!process.env[k]) process.env[k] = v
}

// --- env summary ---
const API_KEY    = process.env.DESIGN_IMAGE_API_KEY || ""
const GPT_EP     = process.env.DESIGN_IMAGE_EDIT_ENDPOINT || "https://api.openai.com/v1/images/edits"
const GPT_MODEL  = process.env.DESIGN_IMAGE_MODEL || "gpt-image-1"
const GEM_EP     = process.env.DESIGN_IMAGE_REMOTE_ENDPOINT || ""
const GEM_MODEL  = process.env.DESIGN_IMAGE_REMOTE_MODEL || "gemini-3-pro-image-preview"
const OUT_DIR    = path.join(ROOT, "outputs", "_tests", "test-edit")

console.log("=== test-edit ===")
console.log(`api_key    : ${API_KEY.slice(0, 12)}…`)
console.log(`gpt ep     : ${GPT_EP}`)
console.log(`gpt model  : ${GPT_MODEL}`)
console.log(`gemini ep  : ${GEM_EP || "(unset — gemini test will skip)"}`)
console.log(`gemini mod : ${GEM_MODEL}`)
console.log(`out dir    : ${OUT_DIR}`)
console.log()

await fs.mkdir(OUT_DIR, { recursive: true })

// ---------------------------------------------------------------- helpers --

// 1×1 transparent PNG placeholder — valid PNG accepted by all backends, no zlib needed
const PLACEHOLDER_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

function makePlaceholderPng(): Buffer {
  return Buffer.from(PLACEHOLDER_PNG_B64, "base64")
}

function sniff(buf: Buffer): string {
  if (buf[0] === 0x89 && buf[1] === 0x50) return "png"
  if (buf[0] === 0xff && buf[1] === 0xd8) return "jpeg"
  if (buf.slice(0,4).toString("ascii") === "RIFF") return "webp"
  if (buf.slice(0,6).toString("ascii").startsWith("GIF8")) return "gif"
  return `unknown(${buf.subarray(0,4).toString("hex")})`
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms)),
  ])
}

// Resolve optional custom reference image from CLI arg
const cliArg = process.argv[2] || ""
const filter = cliArg.startsWith("/") || cliArg.includes("\\") || cliArg.includes(".") ? "" : cliArg.toLowerCase()
const customRefPath = (!filter && cliArg) ? cliArg : ""

async function getRefImage(): Promise<{ buf: Buffer; name: string; mime: string }> {
  if (customRefPath) {
    const p = path.resolve(ROOT, customRefPath)
    const buf = await fs.readFile(p)
    const ext = path.extname(p).toLowerCase()
    const mime = ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/png"
    console.log(`  ref image: ${p} (${buf.length} bytes, ${sniff(buf)})`)
    return { buf, name: path.basename(p), mime }
  }
  // Use built-in placeholder — valid 1×1 PNG accepted by all backends
  const buf = makePlaceholderPng()
  console.log(`  ref image: (built-in 1×1 PNG placeholder, ${buf.length} bytes)`)
  return { buf, name: "ref.png", mime: "image/png" }
}

// ----------------------------------------------------------------- GPT test --

async function testGptEdit() {
  console.log("→ [1/2] gpt-image-2  image_edit  (multipart/form-data)")
  if (!API_KEY) throw new Error("DESIGN_IMAGE_API_KEY is not set in .env")

  const ref = await getRefImage()

  const form = new FormData()
  form.append("model", GPT_MODEL)
  form.append("prompt", "Add a subtle golden frame around the image. Keep the original composition intact.")
  form.append("n", "1")
  form.append("size", "1024x1024")
  form.append("image", new Blob([ref.buf], { type: ref.mime }), ref.name)

  const t0 = Date.now()
  const res = await withTimeout(
    fetch(GPT_EP, {
      method: "POST",
      headers: { authorization: `Bearer ${API_KEY}` },
      body: form as unknown as BodyInit,
    }),
    180_000,
  )

  if (!res.ok) {
    const txt = await res.text().catch(() => "")
    throw new Error(`HTTP ${res.status}: ${txt.slice(0, 400)}`)
  }

  const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> }
  const item = json.data?.[0]
  if (!item) throw new Error(`malformed response: ${JSON.stringify(json).slice(0, 300)}`)

  let buf: Buffer
  if (item.b64_json) {
    buf = Buffer.from(item.b64_json, "base64")
  } else if (item.url) {
    const dl = await fetch(item.url)
    buf = Buffer.from(await dl.arrayBuffer())
  } else {
    throw new Error("no b64_json or url in response item")
  }

  const outFile = path.join(OUT_DIR, `gpt-edit-${Date.now()}.png`)
  await fs.writeFile(outFile, buf)
  const ms = Date.now() - t0
  console.log(`  ✓  ${(ms/1000).toFixed(1)}s  ${sniff(buf)}  ${buf.length} bytes  → ${path.relative(ROOT, outFile)}`)
}

// --------------------------------------------------------------- Gemini test --

async function testGeminiEdit() {
  console.log("→ [2/2] gemini-3-pro-image-preview  image_edit  (JSON + data-URI)")
  if (!GEM_EP) {
    console.log("  SKIPPED — DESIGN_IMAGE_REMOTE_ENDPOINT is not set")
    return
  }
  if (!API_KEY) throw new Error("DESIGN_IMAGE_API_KEY is not set in .env")

  const ref = await getRefImage()
  const b64ref = ref.buf.toString("base64")

  const body = {
    model: GEM_MODEL,
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "Add a subtle golden frame around the image. Keep the original composition intact.\n\nTarget output dimensions: 1024x1024." },
        { type: "image_url", image_url: { url: `data:${ref.mime};base64,${b64ref}` } },
      ],
    }],
  }

  const t0 = Date.now()
  const res = await withTimeout(
    fetch(GEM_EP, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify(body),
    }),
    180_000,
  )

  if (!res.ok) {
    const txt = await res.text().catch(() => "")
    throw new Error(`HTTP ${res.status}: ${txt.slice(0, 400)}`)
  }

  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
  const content = json.choices?.[0]?.message?.content ?? ""
  const m = content.match(/data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/)
  if (!m) throw new Error(`no data-URI in response. First 300 chars: ${content.slice(0, 300)}`)

  const buf = Buffer.from(m[2], "base64")
  const outFile = path.join(OUT_DIR, `gemini-edit-${Date.now()}.png`)
  await fs.writeFile(outFile, buf)
  const ms = Date.now() - t0
  console.log(`  ✓  ${(ms/1000).toFixed(1)}s  ${sniff(buf)}  ${buf.length} bytes  → ${path.relative(ROOT, outFile)}`)
}

// ---------------------------------------------------------------------- run --

let exitCode = 0

if (!filter || filter === "gpt") {
  try { await testGptEdit() }
  catch (e) { console.error(`  ✗  gpt-image-2: ${(e as Error).message}`); exitCode = 1 }
}

if (!filter || filter === "gemini") {
  try { await testGeminiEdit() }
  catch (e) { console.error(`  ✗  gemini: ${(e as Error).message}`); exitCode = 1 }
}

console.log()
console.log(exitCode === 0 ? "ALL PASSED" : "SOME FAILED")
process.exit(exitCode)
