import fs from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"

const ROOT = path.resolve(import.meta.dirname, "..")
process.chdir(ROOT)

const raw = await fs.readFile(".env", "utf8")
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

const body = {
  model: process.env.DESIGN_IMAGE_MODEL || "gpt-image-1",
  prompt: "A scenic view of the Bund (Waitan) along the Huangpu River in Shanghai at dusk, with the Oriental Pearl Tower and Pudong skyline on one side and historic colonial buildings on the other, warm golden hour lighting, cinematic quality, photorealistic.",
  n: 1,
  size: "1024x1024",
}

const t0 = Date.now()
const res = await fetch(process.env.DESIGN_IMAGE_ENDPOINT!, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${process.env.DESIGN_IMAGE_API_KEY}` },
  body: JSON.stringify(body),
})
if (!res.ok) {
  const txt = await res.text().catch(() => "")
  console.error(`HTTP ${res.status}: ${txt.slice(0, 500)}`)
  process.exit(1)
}
const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> }
const item = json.data?.[0]
if (!item) { console.error("no data in response"); process.exit(1) }

let buf: Buffer
if (item.b64_json) {
  buf = Buffer.from(item.b64_json, "base64")
} else if (item.url) {
  buf = Buffer.from(await (await fetch(item.url)).arrayBuffer())
} else {
  console.error("no b64_json or url"); process.exit(1)
}

const outDir = path.join(ROOT, "outputs", "_tests", "huangpu")
await fs.mkdir(outDir, { recursive: true })
const outFile = path.join(outDir, "bund-dusk.png")
await fs.writeFile(outFile, buf)
const ms = Date.now() - t0
const sha = createHash("sha256").update(buf).digest("hex")
console.log(`OK ${(ms / 1000).toFixed(1)}s  ${buf.length} bytes`)
console.log(`File: ${path.resolve(outFile)}`)
console.log(`SHA256: ${sha}`)
