/**
 * scripts/test-generate.ts — Quick smoke test for image_generate.
 *
 * Tests both providers defined in .env:
 *   1. gpt-image-2  →  DESIGN_IMAGE_ENDPOINT + DESIGN_IMAGE_API_KEY
 *   2. gemini-3-pro-image-preview  →  DESIGN_IMAGE_REMOTE_ENDPOINT + DESIGN_IMAGE_API_KEY
 *
 * Run:
 *   npx tsx scripts/test-generate.ts
 *   npx tsx scripts/test-generate.ts gpt      # gpt-image-2 only
 *   npx tsx scripts/test-generate.ts gemini   # gemini only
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
const GPT_EP     = process.env.DESIGN_IMAGE_ENDPOINT || "https://api.openai.com/v1/images/generations"
const GPT_MODEL  = process.env.DESIGN_IMAGE_MODEL || "gpt-image-1"
const GEM_EP     = process.env.DESIGN_IMAGE_REMOTE_ENDPOINT || ""
const GEM_MODEL  = process.env.DESIGN_IMAGE_REMOTE_MODEL || "gemini-3-pro-image-preview"
const OUT_DIR    = path.join(ROOT, "outputs", "_tests", "test-generate")

console.log("=== test-generate ===")
console.log(`api_key    : ${API_KEY.slice(0, 12)}…`)
console.log(`gpt ep     : ${GPT_EP}`)
console.log(`gpt model  : ${GPT_MODEL}`)
console.log(`gemini ep  : ${GEM_EP || "(unset — gemini test will skip)"}`)
console.log(`gemini mod : ${GEM_MODEL}`)
console.log(`out dir    : ${OUT_DIR}`)
console.log()

await fs.mkdir(OUT_DIR, { recursive: true })

const filter = (process.argv[2] || "").toLowerCase()  // "gpt" | "gemini" | ""

// ------------------------------------------------------------------ helpers --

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

// ------------------------------------------------------------------ GPT test --

async function testGptGenerate() {
  console.log("→ [1/2] gpt-image-2  image_generate")
  if (!API_KEY) throw new Error("DESIGN_IMAGE_API_KEY is not set in .env")

  const body = {
    model: GPT_MODEL,
    prompt: "A small red cube floating above a soft pastel-blue gradient. Studio lighting. Minimal.",
    n: 1,
    size: "1024x1024",
  }

  const t0 = Date.now()
  const res = await withTimeout(
    fetch(GPT_EP, {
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

  const outFile = path.join(OUT_DIR, `gpt-image-${Date.now()}.png`)
  await fs.writeFile(outFile, buf)
  const ms = Date.now() - t0
  console.log(`  ✓  ${(ms/1000).toFixed(1)}s  ${sniff(buf)}  ${buf.length} bytes  → ${path.relative(ROOT, outFile)}`)
}

// ---------------------------------------------------------------- Gemini test --

async function testGeminiGenerate() {
  console.log("→ [2/2] gemini-3-pro-image-preview  image_generate")
  if (!GEM_EP) {
    console.log("  SKIPPED — DESIGN_IMAGE_REMOTE_ENDPOINT is not set")
    return
  }
  if (!API_KEY) throw new Error("DESIGN_IMAGE_API_KEY is not set in .env")

  const body = {
    model: GEM_MODEL,
    messages: [{
      role: "user",
      content: "Generate an image: a small red cube floating above a soft pastel-blue gradient. Studio lighting. Minimal.\n\nTarget dimensions: 1024x1024.",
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
  const outFile = path.join(OUT_DIR, `gemini-image-${Date.now()}.png`)
  await fs.writeFile(outFile, buf)
  const ms = Date.now() - t0
  console.log(`  ✓  ${(ms/1000).toFixed(1)}s  ${sniff(buf)}  ${buf.length} bytes  → ${path.relative(ROOT, outFile)}`)
}

// ---------------------------------------------------------------------- run --

let exitCode = 0

if (!filter || filter === "gpt") {
  try { await testGptGenerate() }
  catch (e) { console.error(`  ✗  gpt-image-2: ${(e as Error).message}`); exitCode = 1 }
}

if (!filter || filter === "gemini") {
  try { await testGeminiGenerate() }
  catch (e) { console.error(`  ✗  gemini: ${(e as Error).message}`); exitCode = 1 }
}

console.log()
console.log(exitCode === 0 ? "ALL PASSED" : "SOME FAILED")
process.exit(exitCode)
