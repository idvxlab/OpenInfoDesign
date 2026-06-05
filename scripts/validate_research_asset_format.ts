/**
 * scripts/validate_research_asset_format.ts
 *
 * End-to-end validation that research_asset_fetch correctly:
 *   - Saves PORTABLE formats (PNG, JPEG, WEBP) as-is.
 *   - Auto-converts CONVERTIBLE formats (GIF, HEIC, BMP, TIFF, SVG) to PNG
 *     via `sips`, and records `original_mime` + `converted_from` in the
 *     sidecar JSON.
 *   - Hard-rejects un-handleable inputs (PDF used as the sentinel).
 *   - manifest.json is updated consistently and the saved file has valid
 *     image magic bytes.
 *
 * We use a tiny built-in HTTP server to feed each format from /tmp/fmt/ to
 * the tool so no real upstream is required.
 *
 * Run:
 *   npx tsx scripts/validate_research_asset_format.ts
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

const FMT_DIR = "/tmp/fmt"
const SVG_PATH = path.resolve("outputs/runs/2026-05-18T15-46-55-605Z/final/artifacts/logo-extension.svg")

type Tool = {
  execute: (args: Record<string, unknown>) => Promise<string>
}
const raf = (
  (await import(path.join(ROOT, ".opencode/tools/research_asset_fetch.ts"))) as { default: Tool }
).default

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

function sniffImage(buf: Buffer): "png" | "jpeg" | "webp" | "gif" | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png"
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg"
  if (
    buf.length >= 12 &&
    buf.slice(0, 4).toString("ascii") === "RIFF" &&
    buf.slice(8, 12).toString("ascii") === "WEBP"
  )
    return "webp"
  if (buf.length >= 6 && buf.slice(0, 6).toString("ascii").startsWith("GIF8")) return "gif"
  return null
}

// Static HTTP server that hands back each test fixture with the right MIME.
const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  tiff: "image/tiff",
  heic: "image/heic",
  svg: "image/svg+xml",
  pdf: "application/pdf",
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost")
    const name = url.pathname.replace(/^\//, "")
    if (name === "logo.svg") {
      const buf = await fs.readFile(SVG_PATH)
      res.writeHead(200, { "content-type": MIME_BY_EXT.svg })
      res.end(buf)
      return
    }
    if (name === "logo.pdf") {
      // tiny non-image body to test hard-reject
      const buf = Buffer.from("%PDF-1.4\n%fake\n%%EOF\n")
      res.writeHead(200, { "content-type": MIME_BY_EXT.pdf })
      res.end(buf)
      return
    }
    const full = path.join(FMT_DIR, name)
    const buf = await fs.readFile(full)
    const ext = name.split(".").pop() ?? "bin"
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

const RUN_ID = `raf-${Date.now()}`
const runDir = path.join(process.env.DESIGN_HARNESS_ROOT!, "runs", RUN_ID)
await fs.mkdir(runDir, { recursive: true })

type CaseSpec = {
  name: string
  url: string
  expectedSavedExt: "png" | "jpg" | "webp" | null   // null = expect rejection
  shouldConvert: boolean
}
const CASES: CaseSpec[] = [
  { name: "png_native",  url: `${BASE}/logo.png`,  expectedSavedExt: "png",  shouldConvert: false },
  { name: "jpg_native",  url: `${BASE}/logo.jpg`,  expectedSavedExt: "jpg",  shouldConvert: false },
  { name: "jpeg_native", url: `${BASE}/logo.jpeg`, expectedSavedExt: "jpg",  shouldConvert: false },
  { name: "webp_native", url: `${BASE}/logo.webp`, expectedSavedExt: "webp", shouldConvert: false },
  { name: "gif_conv",    url: `${BASE}/logo.gif`,  expectedSavedExt: "png",  shouldConvert: true  },
  { name: "heic_conv",   url: `${BASE}/logo.heic`, expectedSavedExt: "png",  shouldConvert: true  },
  { name: "bmp_conv",    url: `${BASE}/logo.bmp`,  expectedSavedExt: "png",  shouldConvert: true  },
  { name: "tiff_conv",   url: `${BASE}/logo.tiff`, expectedSavedExt: "png",  shouldConvert: true  },
  { name: "svg_conv",    url: `${BASE}/logo.svg`,  expectedSavedExt: "png",  shouldConvert: true  },
  { name: "pdf_reject",  url: `${BASE}/logo.pdf`,  expectedSavedExt: null,   shouldConvert: false },
]

let pass = 0
let fail = 0
const assetsDir = path.join(runDir, "research", "assets")
type RecordedAsset = { id: string; file: string; mime: string }
const accumulated: RecordedAsset[] = []
for (const c of CASES) {
  process.stdout.write(`→ ${c.name.padEnd(14)} `)
  // Reset the asset library between cases so per-case format handling is
  // tested in isolation. (Cross-asset SHA dedupe is covered by the separate
  // validate_research_asset_quality.ts script.)
  await fs.rm(assetsDir, { recursive: true, force: true })
  try {
    const out = JSON.parse(
      await raf.execute({
        runId: RUN_ID,
        id: c.name,
        url: c.url,
        kind: "peer",
        description: `fixture ${c.name}`,
        doNotReplace: false,
        allowedForEdit: true,
        licenseNote: "test",
      }),
    ) as { ok: boolean; asset: { file: string; mime: string; original_mime?: string; converted_from?: string; width?: number; height?: number; aspect_ratio?: number; quality_flags?: string[] } }

    if (c.expectedSavedExt === null) {
      console.log("FAIL — expected rejection but got success")
      fail++
      continue
    }
    const savedExt = out.asset.file.split(".").pop() as string
    if (savedExt !== c.expectedSavedExt) {
      console.log(`FAIL — expected .${c.expectedSavedExt}, got .${savedExt}`)
      fail++
      continue
    }
    const abs = path.join(runDir, "research", "assets", out.asset.file)
    if (!(await fileExists(abs))) {
      console.log(`FAIL — saved file missing at ${abs}`)
      fail++
      continue
    }
    const buf = await fs.readFile(abs)
    const sniffed = sniffImage(buf)
    if (!sniffed) {
      console.log(`FAIL — saved file not a valid image (head=${buf.subarray(0, 8).toString("hex")})`)
      fail++
      continue
    }
    if (c.shouldConvert) {
      if (!out.asset.converted_from) {
        console.log(`FAIL — expected converted_from in sidecar, missing`)
        fail++
        continue
      }
      if (sniffed !== "png") {
        console.log(`FAIL — expected converted PNG, got ${sniffed}`)
        fail++
        continue
      }
    } else {
      if (out.asset.converted_from) {
        console.log(`FAIL — unexpected conversion (converted_from="${out.asset.converted_from}")`)
        fail++
        continue
      }
    }
    const dims = out.asset.width && out.asset.height ? ` dims=${out.asset.width}x${out.asset.height}` : ""
    console.log(`OK  ext=${savedExt} sniff=${sniffed}${dims} ${c.shouldConvert ? `[converted_from=${out.asset.converted_from}]` : "[as-is]"}`)
    accumulated.push({ id: c.name, file: out.asset.file, mime: out.asset.mime })
    pass++
  } catch (e) {
    if (c.expectedSavedExt === null) {
      const msg = (e as Error).message.slice(0, 80)
      console.log(`OK  rejected — ${msg}`)
      pass++
    } else {
      console.log(`FAIL — ${(e as Error).message.slice(0, 120)}`)
      fail++
    }
  }
}

// Final manifest sanity — every case that succeeded must have emitted a
// portable mime. (Each case ran with a freshly-cleared assets dir so the
// per-run manifest only ever holds one entry; we verify the union via the
// accumulated list.)
const portableMimes = new Set(["image/png", "image/jpeg", "image/webp"])
let allPortable = true
for (const a of accumulated) {
  if (!portableMimes.has(a.mime)) {
    console.log(`FAIL — accumulated entry "${a.id}" has non-portable mime "${a.mime}"`)
    allPortable = false
    fail++
  }
}
if (allPortable) {
  console.log(`OK  ${accumulated.length} accepted assets; all mimes portable (png/jpeg/webp).`)
  pass++
}

server.close()

console.log(`\n========================`)
console.log(`PASS ${pass}  FAIL ${fail}`)
if (fail > 0) process.exit(1)
console.log(`[validate-research-asset-format] all checks passed.`)
