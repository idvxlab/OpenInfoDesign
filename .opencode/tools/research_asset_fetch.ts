/**
 * research_asset_fetch — Downloads a binary reference asset (image) under
 * research/assets/ for a run, writes a sidecar JSON, and appends to the
 * shared research/assets/manifest.json.
 *
 * Why a dedicated tool?
 *  - Forces every downloaded asset to be recorded with provenance, kind,
 *    licensing notes and whether the Designer is allowed to *edit* it
 *    (`allowed_for_edit`) or must merely *reference* it (`do_not_replace`).
 *  - Centralises file naming + manifest book-keeping so Designer and Critic
 *    can rely on a stable shape.
 *  - Only Research is permitted to invoke it (research-only scope).
 *
 * The asset library is the bridge between Research's findings and the
 * Designer's `image_edit` calls: Designer reads `manifest.json` and chooses
 * a reference image to compose into the final PNG deliverable.
 *
 * The tool also enforces an *asset-quality* contract: it captures pixel
 * dimensions via `sips`, computes SHA-256 dedupe against the rest of the
 * run's manifest, hard-rejects tiny/placeholder/favicon-shaped junk, and
 * records `quality_flags` so Designer and Critic can rank references
 * without re-downloading them. `assessQuality()` and `getSipsDimensions()`
 * are exported so the post-pass `research_asset_validate` tool can apply
 * the same rules to existing manifest entries.
 */

import { tool } from "@opencode-ai/plugin"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"

const ALLOWED_KINDS = ["logo", "campus", "application", "peer", "other"] as const
export type AssetKind = (typeof ALLOWED_KINDS)[number]

export type AssetEntry = {
  id: string
  file: string                 // path relative to research/assets/
  source_url: string
  source_page_url?: string     // HTML page on which the asset URL was discovered
  source_domain?: string       // hostname of source_url
  kind: AssetKind
  do_not_replace: boolean      // Designer must NOT synthesize a replacement
  allowed_for_edit: boolean    // Designer MAY pass this to image_edit
  license_note: string
  description?: string
  retrieved_at: string
  sha256: string
  bytes: number
  mime: string
  original_mime?: string       // present iff the asset was auto-converted
  converted_from?: string      // e.g. "svg" — original extension before conversion
  width?: number               // pixel width (sips), absent if dimensions unreadable
  height?: number              // pixel height (sips), absent if dimensions unreadable
  aspect_ratio?: number        // width / height, 4dp
  quality_flags?: string[]     // non-fatal concerns — see assessQuality()
}

// Format policy
// =============
// PORTABLE = formats that BOTH image-edit endpoints accept as-is, so they can
//            be passed straight to `image_edit` regardless of provider:
//              · gpt-image-2 (/v1/images/edits multipart) → png/jpeg/webp/gif
//              · gemini-3-pro-image-preview (chat.completions image_url) →
//                png/jpeg/webp/heic/heif
//            Intersection = { png, jpg, webp }.
//
// CONVERTIBLE = formats only one endpoint accepts OR neither accepts but a
//               local rasteriser can normalise to png. We auto-convert these
//               to PNG via `sips` (macOS built-in) at fetch time so the asset
//               library remains 100% cross-provider portable. Includes svg,
//               gif (rejected by Gemini), heic/heif (rejected by gpt-image-2),
//               and bmp/tiff (rejected by both).
//
// Anything else → hard reject with an instruction to find a raster URL.
const PORTABLE_EXTS = new Set(["png", "jpg", "jpeg", "webp"])
const CONVERTIBLE_EXTS = new Set(["gif", "heic", "heif", "bmp", "tiff", "tif", "svg"])

function extFromContentType(ct: string): string {
  const c = ct.toLowerCase()
  if (c.includes("png")) return "png"
  if (c.includes("jpeg") || c.includes("jpg")) return "jpg"
  if (c.includes("webp")) return "webp"
  if (c.includes("gif")) return "gif"
  if (c.includes("svg")) return "svg"
  if (c.includes("heic")) return "heic"
  if (c.includes("heif")) return "heif"
  if (c.includes("bmp")) return "bmp"
  if (c.includes("tiff") || c.includes("tif")) return "tiff"
  return "bin"
}

function extFromUrl(url: string): string | null {
  try {
    const u = new URL(url)
    const m = /\.(png|jpe?g|webp|gif|svg|heic|heif|bmp|tiff?)(\?|$)/i.exec(u.pathname)
    if (!m) return null
    let raw = m[1].toLowerCase()
    if (raw === "jpeg") raw = "jpg"
    if (raw === "tif") raw = "tiff"
    return raw
  } catch {
    return null
  }
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController()
  const handle = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "user-agent":
          "ai-design-harness/research-asset-fetch (+https://opencode.ai)",
      },
    })
  } finally {
    clearTimeout(handle)
  }
}

/**
 * Convert an arbitrary on-disk image to PNG using macOS `sips`. `sips` ships
 * with macOS, has no dependencies, and reads gif/heic/heif/bmp/tiff/svg/png/
 * jpeg/webp (the formats we care about). Returns the PNG bytes.
 *
 * If `sips` is not available (non-macOS host), the promise rejects with a
 * clear error message instructing Research to find a portable raster URL.
 */
async function sipsConvertToPng(srcPath: string): Promise<Buffer> {
  if (os.platform() !== "darwin") {
    throw new Error(
      "research_asset_fetch: auto-conversion to PNG requires macOS's `sips` (not available on this host). " +
        "Find a PNG / JPEG / WEBP version of this asset and re-fetch.",
    )
  }
  const dst = path.join(
    os.tmpdir(),
    `raf-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`,
  )
  await new Promise<void>((resolve, reject) => {
    const child = spawn("sips", ["-s", "format", "png", srcPath, "--out", dst], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stderr = ""
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString()
    })
    child.on("error", (err) => reject(err))
    child.on("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`sips exited with code ${code}: ${stderr.trim()}`))
    })
  })
  const buf = await fs.readFile(dst)
  await fs.unlink(dst).catch(() => {})
  if (buf.length < 8 || !(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) {
    throw new Error(
      `research_asset_fetch: sips produced output that is not a valid PNG (first bytes: ${buf.subarray(0, 8).toString("hex")}).`,
    )
  }
  return buf
}

/**
 * Read pixel dimensions via `sips -g pixelWidth -g pixelHeight`. Returns
 * `null` on non-macOS hosts or if sips fails — callers should treat this
 * as "dimensions unknown", NOT as a hard failure (some asset libraries are
 * still useful even without dimensions).
 */
export async function getSipsDimensions(filePath: string): Promise<{ width: number; height: number } | null> {
  if (os.platform() !== "darwin") return null
  try {
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn("sips", ["-g", "pixelWidth", "-g", "pixelHeight", filePath], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout?.on("data", (c) => {
        stdout += c.toString()
      })
      child.stderr?.on("data", (c) => {
        stderr += c.toString()
      })
      child.on("error", (err) => reject(err))
      child.on("close", (code) => {
        if (code === 0) resolve(stdout)
        else reject(new Error(`sips dims exited ${code}: ${stderr.trim()}`))
      })
    })
    const w = /pixelWidth:\s*(\d+)/.exec(out)
    const h = /pixelHeight:\s*(\d+)/.exec(out)
    if (!w || !h) return null
    return { width: parseInt(w[1], 10), height: parseInt(h[1], 10) }
  } catch {
    return null
  }
}

/**
 * Decide whether a fetched asset is fit for purpose.
 *
 * - `hardIssues` → fetch should fail; the asset is unusable as a reference.
 *   (1×1 spacers, suspiciously small bodies, favicons posing as logos.)
 * - `warnings` → save the asset but tag it so Designer/Critic can rank.
 *   (Low-resolution logos, large files, SVG rasterizations, etc.)
 *
 * Exported so research_asset_validate can reuse the same rules.
 */
export function assessQuality(input: {
  kind: AssetKind
  width?: number
  height?: number
  bytes: number
  url: string
  convertedFrom?: string
}): { hardIssues: string[]; warnings: string[] } {
  const { kind, width, height, bytes, url, convertedFrom } = input
  const hardIssues: string[] = []
  const warnings: string[] = []

  // Body size — anything under 512 bytes is almost certainly an HTML error
  // page, a tracking pixel, or a transparent spacer.
  if (bytes < 512) hardIssues.push("suspiciously_small_file")

  if (width && height) {
    const area = width * height
    const maxEdge = Math.max(width, height)
    const minEdge = Math.min(width, height)
    const ratio = width / height

    // Tiny placeholder: ≤ 8px on either axis OR total area < 1024.
    if (width <= 8 || height <= 8 || area < 1024) {
      hardIssues.push("tiny_placeholder")
    }

    // Favicon / app icon masquerading as a logo: URL hints + small square.
    const iconLike =
      /(favicon|apple-touch-icon|\/icons?\/|icon[-_.])/i.test(url) &&
      ratio > 0.8 &&
      ratio < 1.25 &&
      maxEdge <= 192
    if (kind === "logo" && iconLike) hardIssues.push("likely_favicon_or_icon_not_logo")

    // Warnings (allow + flag).
    if (kind === "logo" && (maxEdge < 512 || minEdge < 64)) {
      warnings.push("low_resolution_logo")
    }
    if (kind !== "logo" && maxEdge < 900) {
      warnings.push("low_resolution_reference")
    }
    if (ratio < 0.25 || ratio > 4) warnings.push("extreme_aspect_ratio")
  } else {
    warnings.push("dimensions_unknown")
  }

  if (bytes > 10 * 1024 * 1024) warnings.push("very_large_file")
  if (convertedFrom === "svg") warnings.push("converted_from_svg")

  return { hardIssues, warnings }
}

type Manifest = { runId: string; assets: AssetEntry[]; updated_at: string }

async function readManifest(manifestPath: string, runId: string, retrievedAt: string): Promise<Manifest> {
  try {
    const raw = await fs.readFile(manifestPath, "utf8")
    const parsed = JSON.parse(raw) as Partial<Manifest>
    return {
      runId: parsed.runId ?? runId,
      assets: Array.isArray(parsed.assets) ? (parsed.assets as AssetEntry[]) : [],
      updated_at: retrievedAt,
    }
  } catch {
    return { runId, assets: [], updated_at: retrievedAt }
  }
}

export default tool({
  description:
    "Download a reference image asset from a URL into research/assets/, record provenance " +
    "(dimensions, sha256, source page URL, quality flags), and append a structured entry to " +
    "research/assets/manifest.json. Auto-rejects tiny placeholders, favicon-shaped icons that " +
    "claim to be logos, and exact SHA duplicates already present in the run. Only design-research " +
    "should invoke this. Use it for official logos, campus photos, and peer/competitor reference " +
    "images. Mark `do_not_replace: true` for protected identity assets (e.g. official logos) so " +
    "Designer must NOT regenerate them.",
  args: {
    runId: tool.schema.string(),
    runDir: tool.schema
      .string()
      .describe(
        "Absolute path to the run directory (paths.runDir from run_init response). " +
        "The tool downloads assets to <runDir>/research/assets/.",
      ),
    id: tool.schema
      .string()
      .describe(
        "Stable asset id (e.g. 'official-logo', 'campus-1'). Used in the saved filename.",
      ),
    url: tool.schema.string().describe("HTTP(S) URL to download"),
    kind: tool.schema
      .string()
      .describe(`One of: ${ALLOWED_KINDS.join(", ")}`),
    description: tool.schema
      .string()
      .optional()
      .describe("Short human-readable description of the asset"),
    sourcePageUrl: tool.schema
      .string()
      .optional()
      .describe(
        "HTML page on which the asset URL was discovered (e.g. the homepage). " +
          "Recorded for provenance and used by Critic to verify the asset belongs to the target.",
      ),
    doNotReplace: tool.schema
      .boolean()
      .optional()
      .describe(
        "True if Designer must NOT synthesize a replacement (e.g. official logo). Default false.",
      ),
    allowedForEdit: tool.schema
      .boolean()
      .optional()
      .describe(
        "True if Designer MAY pass this image to image_edit as a reference. Default true.",
      ),
    licenseNote: tool.schema
      .string()
      .optional()
      .describe("Free-form licensing note (e.g. 'official site, fair-use reference only')"),
    timeoutMs: tool.schema
      .number()
      .optional()
      .describe("Network timeout in ms (default 30000, max 120000)"),
  },
  async execute(args) {
    if (!ALLOWED_KINDS.includes(args.kind as AssetKind)) {
      throw new Error(
        `research_asset_fetch: invalid kind "${args.kind}". Must be one of ${ALLOWED_KINDS.join(", ")}`,
      )
    }
    const kind = args.kind as AssetKind

    const safeId = args.id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) ||
      `asset-${Date.now()}`

    const assetsDir = path.join(args.runDir, "research", "assets")
    await fs.mkdir(assetsDir, { recursive: true })

    const timeout = Math.min(Math.max(args.timeoutMs ?? 30_000, 1_000), 120_000)
    const res = await fetchWithTimeout(args.url, timeout)
    if (!res.ok) {
      throw new Error(
        `research_asset_fetch: HTTP ${res.status} fetching ${args.url}`,
      )
    }
    const mime =
      res.headers.get("content-type")?.split(";")[0].trim() || "application/octet-stream"
    const rawBuf = Buffer.from(await res.arrayBuffer())
    if (rawBuf.length === 0) {
      throw new Error(`research_asset_fetch: 0-byte body from ${args.url}`)
    }

    let detectedExt = extFromUrl(args.url) || extFromContentType(mime)
    // .jpeg → .jpg for filename consistency
    if (detectedExt === "jpeg") detectedExt = "jpg"

    let buf: Buffer = rawBuf
    let savedExt = detectedExt
    let savedMime = mime
    let convertedFrom: string | undefined
    let originalMime: string | undefined

    if (PORTABLE_EXTS.has(detectedExt)) {
      // Save as-is; already accepted by both image-edit endpoints.
      savedExt = detectedExt
    } else if (CONVERTIBLE_EXTS.has(detectedExt)) {
      // Auto-convert to PNG via sips so the asset library remains
      // portable across both image-edit providers.
      const tmpSrc = path.join(
        os.tmpdir(),
        `raf-src-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${detectedExt}`,
      )
      await fs.writeFile(tmpSrc, rawBuf)
      try {
        buf = await sipsConvertToPng(tmpSrc)
      } finally {
        await fs.unlink(tmpSrc).catch(() => {})
      }
      originalMime = mime
      convertedFrom = detectedExt
      savedExt = "png"
      savedMime = "image/png"
    } else {
      throw new Error(
        `research_asset_fetch: refused to save ${args.url}: detected non-image extension "${detectedExt}" ` +
          `(content-type ${mime}). Portable formats (saved as-is): PNG / JPEG / WEBP. ` +
          `Auto-convertible formats (normalised to PNG): GIF / HEIC / HEIF / BMP / TIFF / SVG. ` +
          `Anything else must be re-published in a supported format.`,
      )
    }

    // SHA-256 of the final saved bytes (post-conversion).
    const sha = createHash("sha256").update(buf).digest("hex")
    const retrievedAt = new Date().toISOString()

    const manifestPath = path.join(assetsDir, "manifest.json")
    const manifest = await readManifest(manifestPath, args.runId, retrievedAt)

    // Dedupe by sha256 — if another asset id already carries this exact
    // content, refuse and instruct Research to reuse the existing id. This
    // prevents inflated asset counts via CDN aliases / mirrored URLs.
    const duplicate = manifest.assets.find((a) => a.id !== safeId && a.sha256 === sha)
    if (duplicate) {
      throw new Error(
        `research_asset_fetch: duplicate asset (sha256=${sha.slice(0, 16)}…). ` +
          `Already fetched as "${duplicate.id}" from ${duplicate.source_url}. ` +
          `Reuse that id instead of double-counting this image.`,
      )
    }

    // Write file to its final path so we can run sips against it.
    const fileName = `${safeId}.${savedExt}`
    const filePath = path.join(assetsDir, fileName)
    await fs.writeFile(filePath, buf)

    // Read dimensions (may be null on non-macOS or if sips fails — we treat
    // that as a soft warning, not a hard failure).
    const dims = await getSipsDimensions(filePath)
    const width = dims?.width
    const height = dims?.height

    // Quality gate. Hard issues → delete the file and throw.
    const quality = assessQuality({
      kind,
      width,
      height,
      bytes: buf.length,
      url: args.url,
      convertedFrom,
    })
    if (quality.hardIssues.length > 0) {
      await fs.unlink(filePath).catch(() => {})
      throw new Error(
        `research_asset_fetch: rejected ${args.url} (id=${safeId}, kind=${kind}) — ` +
          `hard quality issues: ${quality.hardIssues.join(", ")}. ` +
          `Find a higher-quality URL or, if this is a favicon/icon, fetch a larger raster from a press kit / brand page.`,
      )
    }

    const sourceDomain = (() => {
      try {
        return new URL(args.url).hostname
      } catch {
        return undefined
      }
    })()

    const sidecar: AssetEntry = {
      id: safeId,
      file: fileName,
      source_url: args.url,
      ...(args.sourcePageUrl ? { source_page_url: args.sourcePageUrl } : {}),
      ...(sourceDomain ? { source_domain: sourceDomain } : {}),
      kind,
      do_not_replace: args.doNotReplace ?? (kind === "logo"),
      allowed_for_edit: args.allowedForEdit ?? true,
      license_note: args.licenseNote ?? "",
      description: args.description ?? "",
      retrieved_at: retrievedAt,
      sha256: sha,
      bytes: buf.length,
      mime: savedMime,
      ...(originalMime ? { original_mime: originalMime } : {}),
      ...(convertedFrom ? { converted_from: convertedFrom } : {}),
      ...(width && height
        ? {
            width,
            height,
            aspect_ratio: Number((width / height).toFixed(4)),
          }
        : {}),
      ...(quality.warnings.length > 0 ? { quality_flags: quality.warnings } : {}),
    }
    await fs.writeFile(
      path.join(assetsDir, `${fileName}.json`),
      JSON.stringify(sidecar, null, 2),
      "utf8",
    )

    // Append (or replace by id) the entry in the assets manifest.
    manifest.assets = manifest.assets.filter((a) => a.id !== safeId)
    manifest.assets.push(sidecar)
    manifest.updated_at = retrievedAt

    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8")

    return JSON.stringify(
      {
        ok: true,
        runId: args.runId,
        asset: sidecar,
        assets_dir: assetsDir,
        manifest_path: manifestPath,
        total_assets: manifest.assets.length,
        quality_warnings: quality.warnings,
      },
      null,
      2,
    )
  },
})
