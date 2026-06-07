/**
 * image_edit — Image-edit tool that calls a local OpenAI-compatible
 * `/v1/images/edits` endpoint. Used by the Designer to compose the final PNG
 * deliverable set by editing one or more reference images from
 * `research/assets/` (e.g. taking the official 创智学院 logo and editing it
 * onto a poster background, or layering a campus photo into a campaign mockup).
 *
 * Why a separate tool from image_generate?
 *  - The OpenAI-compatible /v1/images/edits API is multipart/form-data with
 *    one or more `image` file fields (plus optional `mask`), not JSON.
 *  - Reference images live under `research/assets/` (Research-owned) but the
 *    edited output must land in `artifacts/edits/` (Designer-owned) and stay
 *    referenced by `<img src="edits/...">` from the gallery HTML.
 *  - The sidecar JSON we write next to each output records every reference
 *    path + sha256 so Critic can verify Designer did NOT silently regenerate
 *    a `do_not_replace` asset.
 *
 * Backends
 * --------
 *   "codex"  — POST <endpoint> multipart/form-data with bearer token.
 *              Default endpoint: https://api.openai.com/v1/images/edits
 *              Expects { data: [{ b64_json | url }, ...] }.
 *   "mock"   — Skips the network; writes the SAME 1×1 PNG fallback used by
 *              image_generate so smoke tests still produce real PNGs.
 *
 * Environment
 * -----------
 *   DESIGN_IMAGE_BACKEND        codex | mock         (default: codex)
 *   DESIGN_IMAGE_EDIT_ENDPOINT  full URL             (default: https://api.openai.com/v1/images/edits)
 *   DESIGN_IMAGE_API_KEY        bearer token         (required for "codex" backend)
 *   DESIGN_IMAGE_MODEL          model name           (default: gpt-image-1)
 *   DESIGN_IMAGE_DEFAULT_SIZE   size string          (default: 1024x1024)
 *
 * Returns:
 *   { ok, backend, items: [{ id, file, relativePath, prompt, references, ... }] }
 */

import { tool } from "@opencode-ai/plugin"
import fs from "node:fs/promises"
import fsSync from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"

// The run directory is now passed explicitly via args.runDir (computed once by
// run_init and threaded through all tool calls). No independent path resolution
// is needed here — the tool simply writes to args.runDir/artifacts/edits/.

/**
 * Lazily load `.env` into process.env at tool-execute time.
 *
 * Why this exists: OpenCode runs the tool inside its long-lived host process.
 * If the operator launched `opencode` directly (without `./bin/start.sh`), the
 * `.env` file was never sourced into that process and DESIGN_IMAGE_API_KEY /
 * DESIGN_IMAGE_REMOTE_API_KEY are empty even though `.env` on disk has them.
 * Each Bash tool call runs in a fresh shell, so it can't repair the parent
 * opencode process — but the image tools themselves CAN read the file from
 * disk and patch process.env in-process.
 *
 * Strategy:
 *   • Walk up from process.cwd() (capped at 6 levels) looking for `.env`.
 *   • Parse simple KEY=VAL lines (strip matching surrounding quotes).
 *   • Do NOT overwrite vars that are already set — a launcher-supplied or
 *     test-injected override always wins.
 *   • Cache the result so we only hit disk once per process.
 *
 * Mirrors the helper in image_generate.ts; duplicated rather than shared so
 * each tool file remains self-contained (matches the existing convention for
 * archivePreviousIfExists / sniffImageMagic in this codebase).
 */
let dotEnvLoaded = false
function ensureDotEnvLoaded(): void {
  if (dotEnvLoaded) return
  dotEnvLoaded = true

  // Build the list of directories to search. We try import.meta.url FIRST
  // because the opencode desktop sidecar's process.cwd() is NOT the project
  // directory — the sidecar serves all workspaces from a fixed CWD. Using the
  // tool file's own path (which is always under <project>/.opencode/tools/) we
  // can reliably locate the project root regardless of how opencode was started.
  //
  // Mirrors the helper in image_generate.ts; duplicated to keep each tool file
  // self-contained.
  const searchDirs: string[] = []

  try {
    // Tool lives at <project>/.opencode/tools/<name>.ts
    // dirname × 1 → .opencode/tools/  ×2 → .opencode/  ×3 → project root
    const toolDir = path.dirname(fileURLToPath(import.meta.url))
    searchDirs.push(path.resolve(toolDir, "../../"))
  } catch {
    // import.meta.url unavailable (e.g. CommonJS shim); fall through to cwd walk
  }

  // Fall back: walk up from process.cwd() (works when launched via start.sh)
  let dir = process.cwd()
  for (let depth = 0; depth < 6; depth++) {
    searchDirs.push(dir)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  for (const searchDir of searchDirs) {
    const candidate = path.join(searchDir, ".env")
    try {
      const raw = fsSync.readFileSync(candidate, "utf8")
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith("#")) continue
        const eq = trimmed.indexOf("=")
        if (eq < 0) continue
        const k = trimmed.slice(0, eq).trim()
        let v = trimmed.slice(eq + 1).trim()
        if (
          (v.startsWith('"') && v.endsWith('"')) ||
          (v.startsWith("'") && v.endsWith("'"))
        ) {
          v = v.slice(1, -1)
        }
        // Never overwrite an explicit env value (launcher / test injection wins).
        if (!process.env[k]) process.env[k] = v
      }
      return // found and loaded
    } catch {
      // .env not present in this dir; try next
    }
  }
}


const PROVIDER_GPT = "gpt-image-2"
const PROVIDER_GEMINI = "gemini-3-pro-image-preview"
type Provider = typeof PROVIDER_GPT | typeof PROVIDER_GEMINI
const KNOWN_PROVIDERS: Provider[] = [PROVIDER_GPT, PROVIDER_GEMINI]

// Read every env-driven knob *lazily* (on each access) instead of caching at
// module-load time. OpenCode may import this tool before the launcher has
// finished propagating .env into process.env — caching once would freeze
// `remoteApiKey: ""` and produce "missing remote API key" errors even after
// the var is later set. Each property below re-reads process.env at access
// time so the values are always current.
const DEFAULTS = {
  get backend() {
    return process.env.DESIGN_IMAGE_BACKEND || "codex"
  },
  get provider(): Provider {
    return (process.env.DESIGN_IMAGE_PROVIDER || PROVIDER_GPT) as Provider
  },
  // gpt-image-2 (OpenAI-compatible /v1/images/edits, multipart)
  get endpoint() {
    return process.env.DESIGN_IMAGE_EDIT_ENDPOINT || "https://api.openai.com/v1/images/edits"
  },
  get apiKey() {
    return process.env.DESIGN_IMAGE_API_KEY || ""
  },
  get model() {
    return process.env.DESIGN_IMAGE_MODEL || "gpt-image-1"
  },
  // gemini-3-pro-image-preview (OpenAI-compatible /v1/chat/completions, multimodal JSON)
  get remoteEndpoint() {
    return process.env.DESIGN_IMAGE_REMOTE_ENDPOINT || ""
  },
  get remoteApiKey() {
    // Fall back to the gpt-image-2 key if the remote-specific one is unset —
    // many local routers (e.g. the harness's codex router) use one bearer
    // token for every model on the same host.
    return process.env.DESIGN_IMAGE_REMOTE_API_KEY || process.env.DESIGN_IMAGE_API_KEY || ""
  },
  get remoteModel() {
    return process.env.DESIGN_IMAGE_REMOTE_MODEL || PROVIDER_GEMINI
  },
  get size() {
    return process.env.DESIGN_IMAGE_DEFAULT_SIZE || "1024x1024"
  },
}

// Live gpt-image-2 edit endpoint enforces the same minimum pixel budget as
// image_generate: sizes below 1024×1024 return HTTP 400. We mirror that here
// so the failure surfaces at argument validation instead of at upstream call time.
const VALID_SIZES = new Set([
  "1024x1024",
  "1024x1792",
  "1792x1024",
  "1024x1536",
  "1536x1024",
  "2048x2048",
])

// 1×1 transparent PNG fallback used by the mock backend (mirrors image_generate).
const PLACEHOLDER_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="

// Subdirectory under artifacts/ that holds prior-round versions when a deliverable
// is re-rendered during a revision round. Mirrors image_generate; see that
// tool's REVISIONS_SUBDIR comment for the rationale.
const REVISIONS_SUBDIR = "_revisions"

/**
 * If `<artifactsDir>/<relPath>` already exists, move it (and its sidecar JSON)
 * into `<artifactsDir>/_revisions/r<prevRevision>/<relPath>`. Returns the prior
 * revision number (0 if no file existed, so the caller can compute `revision`).
 *
 * Mirrors the helper in image_generate.ts. We duplicate the code rather than
 * sharing a module to keep each tool file self-contained (OpenCode loads tools
 * by file, and shared helpers add an import resolution edge case).
 */
async function archivePreviousIfExists(
  artifactsDir: string,
  relPath: string,
): Promise<number> {
  const currentPath = path.join(artifactsDir, relPath)
  try {
    await fs.stat(currentPath)
  } catch {
    return 0 // no prior file → fresh write, new revision = 1
  }
  let prevRevision = 1
  try {
    const sidecarRaw = await fs.readFile(`${currentPath}.json`, "utf8")
    const sidecar = JSON.parse(sidecarRaw) as { revision?: number }
    if (typeof sidecar.revision === "number" && sidecar.revision >= 1) {
      prevRevision = sidecar.revision
    }
  } catch {
    // missing or malformed sidecar — treat the existing file as revision 1
  }
  const archiveDir = path.join(
    artifactsDir,
    REVISIONS_SUBDIR,
    `r${prevRevision}`,
    path.dirname(relPath),
  )
  await fs.mkdir(archiveDir, { recursive: true })
  const baseName = path.basename(relPath)
  await fs.rename(currentPath, path.join(archiveDir, baseName))
  try {
    await fs.rename(`${currentPath}.json`, path.join(archiveDir, `${baseName}.json`))
  } catch {
    // sidecar may not exist; safe to ignore
  }
  return prevRevision
}

type EditedImage = {
  id: string
  /** Absolute / project-relative path on disk, e.g. .design-harness/runs/<id>/artifacts/edits/01-poster.png */
  file: string
  /** Path that HTML deliverables must use as src="...", relative to artifacts/, e.g. edits/01-poster.png */
  relativePath: string
  size: string
  prompt: string
  references: Array<{ path: string; sha256: string; bytes: number }>
  sha256: string
  mime: string
}

function sanitizeId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80) || `edit-${Date.now()}`
}

function extToMime(file: string): string {
  const e = path.extname(file).toLowerCase().replace(".", "")
  if (e === "png") return "image/png"
  if (e === "jpg" || e === "jpeg") return "image/jpeg"
  if (e === "webp") return "image/webp"
  if (e === "gif") return "image/gif"
  if (e === "svg") return "image/svg+xml"
  return "application/octet-stream"
}

/**
 * Identify common image formats by magic bytes. Returns the canonical short
 * name (png/jpeg/webp/gif) or null if unrecognised.
 */
function sniffImageMagic(buf: Buffer): "png" | "jpeg" | "webp" | "gif" | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "png"
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg"
  if (
    buf.length >= 12 &&
    buf.slice(0, 4).toString("ascii") === "RIFF" &&
    buf.slice(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp"
  }
  if (buf.length >= 6 && buf.slice(0, 6).toString("ascii").startsWith("GIF8")) return "gif"
  return null
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController()
  const handle = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(handle)
  }
}

// The live gpt-image-2 backend occasionally responds with HTTP 502
// "stream disconnected before completion" under load. These are transient and
// resolve on retry. Mirrors the retry policy in image_generate.ts so both
// tools behave consistently against the same upstream service.
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504])

/**
 * Produce a short hint appended to the HTTP error so the operator knows
 * whether to blame the router (5xx after retries) vs. the request (4xx).
 * Mirrors the helper in image_generate.ts. For 5xx against a localhost
 * endpoint we explicitly call out that the LOCAL ROUTER is up but its
 * UPSTREAM is down, and suggest the canonical fallbacks.
 */
function diagnoseHttpFailure(status: number, endpoint: string): string {
  const isLocal = /(^|\/\/)(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|\/|$)/.test(endpoint)
  if (status === 502 || status === 503 || status === 504) {
    if (isLocal) {
      return (
        ` — the local router is up but its upstream returned ${status}. ` +
        `This is a router/backend issue (not a config error in the harness). ` +
        `Fixes: (a) restart the router serving this endpoint; ` +
        `(b) switch DESIGN_IMAGE_EDIT_ENDPOINT (and DESIGN_IMAGE_API_KEY) to ` +
        `OpenAI's hosted https://api.openai.com/v1/images/edits with an OpenAI key; ` +
        `or (c) call this tool with provider="gemini-3-pro-image-preview" so it uses DESIGN_IMAGE_REMOTE_ENDPOINT instead`
      )
    }
    return ` — upstream returned ${status} after retries; the remote provider is having a bad gateway / availability issue. Try again later`
  }
  if (status === 401 || status === 403) {
    return ` — auth failure (${status}); check DESIGN_IMAGE_API_KEY in .env and re-launch via ./bin/start.sh so OpenCode sees the new value`
  }
  if (status === 404) {
    return ` — 404 usually means DESIGN_IMAGE_EDIT_ENDPOINT path is wrong (expected .../v1/images/edits) or the router does not expose this model under that path`
  }
  if (status === 400) {
    return ` — 400 typically means the request body was rejected (size/model/prompt/reference). See the upstream body below`
  }
  return ""
}

async function callCodexEditBackend(
  prompt: string,
  size: string,
  n: number,
  referencePaths: string[],
  maskPath: string | undefined,
): Promise<RawImage[]> {
  // Pre-load the binary buffers once and reuse them across retries.
  type RefBuf = { buf: Buffer; mime: string; name: string }
  const refBufs: RefBuf[] = []
  for (const ref of referencePaths) {
    refBufs.push({
      buf: await fs.readFile(ref),
      mime: extToMime(ref),
      name: path.basename(ref),
    })
  }
  let maskBuf: RefBuf | null = null
  if (maskPath) {
    maskBuf = {
      buf: await fs.readFile(maskPath),
      mime: extToMime(maskPath),
      name: path.basename(maskPath),
    }
  }

  // Each attempt builds a fresh FormData because Blobs can't be safely reused
  // across fetch invocations.
  function buildForm(): FormData {
    const form = new FormData()
    form.append("model", DEFAULTS.model)
    form.append("prompt", prompt)
    form.append("n", String(Math.max(1, Math.min(n, 4))))
    form.append("size", size)
    for (const r of refBufs) {
      const blob = new Blob([new Uint8Array(r.buf)], { type: r.mime })
      // OpenAI-compatible endpoints accept multiple `image` fields with the
      // same name to pass several references in one call.
      form.append("image", blob, r.name)
    }
    if (maskBuf) {
      const mblob = new Blob([new Uint8Array(maskBuf.buf)], { type: maskBuf.mime })
      form.append("mask", mblob, maskBuf.name)
    }
    return form
  }

  // 4 attempts with exponential backoff starting at 3 s (3 s, 6 s, 12 s).
  // The higher base (vs the 750 ms default) is necessary for third-party relay
  // APIs (e.g. openai-hub.com) that enforce per-IP rate windows of 10–60 s:
  // a short 750 ms pause is almost always still inside the window and so all
  // retries fail. 3 s gives the relay a chance to drain, and 12 s covers most
  // single-minute rate-limit windows.
  const maxAttempts = 4
  const BASE_BACKOFF_MS = 3_000
  let res: Response | null = null
  let lastErr: unknown = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const r = await fetchWithTimeout(
        DEFAULTS.endpoint,
        {
          method: "POST",
          headers: {
            // Do NOT set Content-Type manually: fetch will derive it from FormData
            // with the correct multipart boundary.
            authorization: `Bearer ${DEFAULTS.apiKey}`,
          },
          body: buildForm() as unknown as BodyInit,
        },
        180_000,
      )
      if (r.ok || !RETRY_STATUSES.has(r.status) || attempt === maxAttempts) {
        res = r
        break
      }
      await r.text().catch(() => "")
      const backoff = BASE_BACKOFF_MS * 2 ** (attempt - 1)
      console.warn(
        `[image_edit] HTTP ${r.status}; retrying in ${backoff}ms (attempt ${attempt}/${maxAttempts - 1})`,
      )
      await new Promise((rs) => setTimeout(rs, backoff))
    } catch (e) {
      lastErr = e
      if (attempt === maxAttempts) throw e
      const backoff = BASE_BACKOFF_MS * 2 ** (attempt - 1)
      console.warn(
        `[image_edit] network error: ${(e as Error).message}; retrying in ${backoff}ms (attempt ${attempt}/${maxAttempts - 1})`,
      )
      await new Promise((rs) => setTimeout(rs, backoff))
    }
  }
  if (!res) {
    if (lastErr) throw lastErr
    throw new Error(`image_edit(codex): exhausted ${maxAttempts} attempts without a response`)
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw new Error(
      `image_edit(codex): HTTP ${res.status} from ${DEFAULTS.endpoint}` +
        diagnoseHttpFailure(res.status, DEFAULTS.endpoint) +
        `: ${text.slice(0, 500)}`,
    )
  }
  const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> }
  if (!json.data || !Array.isArray(json.data) || json.data.length === 0) {
    throw new Error(
      `image_edit(codex): malformed response, expected non-empty 'data' array. Got: ${JSON.stringify(json).slice(0, 500)}`,
    )
  }
  return json.data.map((d) => ({ b64: d.b64_json, url: d.url }))
}

async function downloadUrl(url: string): Promise<{ buf: Buffer; mime: string }> {
  const r = await fetchWithTimeout(url, {}, 60_000)
  if (!r.ok) throw new Error(`image_edit: failed to download ${url} — HTTP ${r.status}`)
  const buf = Buffer.from(await r.arrayBuffer())
  const mime = r.headers.get("content-type") || "image/png"
  return { buf, mime }
}

type RawImage = { b64?: string; url?: string; mime?: string }

/**
 * Extract the first base64-encoded image from a Gemini chat.completions
 * response. The model emits `![image](data:image/jpeg;base64,/9j/...)`.
 */
function parseGeminiImageContent(content: string): { b64: string; mime: string } | null {
  const m = content.match(/data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/)
  if (!m) return null
  return { mime: m[1], b64: m[2] }
}

/**
 * Gemini edit path: build a multimodal chat.completions message with the
 * prompt + one or more `image_url` parts (each a data URI). Gemini's
 * supported input mimes are: image/png, image/jpeg, image/jpg, image/webp,
 * image/heic, image/heif. SVG is REJECTED with HTTP 500 by the upstream.
 * Mask is NOT supported by chat.completions and must be rejected at the
 * tool layer before we ever build a request.
 */
async function callGeminiEditBackend(
  prompt: string,
  size: string,
  n: number,
  referencePaths: string[],
): Promise<RawImage[]> {
  if (!DEFAULTS.remoteApiKey) {
    throw new Error(
      "image_edit(gemini-3-pro-image-preview): missing remote API key. " +
        "Set DESIGN_IMAGE_REMOTE_API_KEY (or DESIGN_IMAGE_API_KEY as fallback) in .env. " +
        "If you set it but still see this, the launcher did not propagate .env into " +
        "OpenCode's process — re-launch via ./bin/start.sh (or bin/start.ps1), or run " +
        "`set -a && source .env && set +a && opencode`. The headless runner does this " +
        "automatically via process.loadEnvFile('.env').",
    )
  }
  if (!DEFAULTS.remoteEndpoint) {
    throw new Error(
      "image_edit(gemini-3-pro-image-preview): missing remote endpoint. " +
        "Set DESIGN_IMAGE_REMOTE_ENDPOINT in .env (e.g. https://your-router/v1/chat/completions). " +
        "Re-launch via ./bin/start.sh so the var is in OpenCode's process env.",
    )
  }

  // Pre-load + validate each reference. Reject SVG up-front (server hard-
  // rejects with HTTP 500 "mime type is not supported by Gemini").
  const SUPPORTED_INPUT = new Set(["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"])
  const refParts: Array<{ type: "image_url"; image_url: { url: string } }> = []
  for (const ref of referencePaths) {
    const ext = path.extname(ref).toLowerCase()
    if (ext === ".svg") {
      throw new Error(
        `image_edit(gemini-3-pro-image-preview): reference "${ref}" is SVG, which Gemini does not accept. ` +
          `Supported input formats: PNG, JPEG, WebP, HEIC, HEIF. Either rasterize the SVG to PNG first ` +
          `or call with provider="gpt-image-2" (which also rejects SVG — rasterize either way).`,
      )
    }
    const mime = extToMime(ref)
    if (!SUPPORTED_INPUT.has(mime)) {
      throw new Error(
        `image_edit(gemini-3-pro-image-preview): reference "${ref}" has unsupported mime "${mime}". ` +
          `Supported: ${[...SUPPORTED_INPUT].join(", ")}.`,
      )
    }
    const buf = await fs.readFile(ref)
    const b64 = buf.toString("base64")
    refParts.push({ type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } })
  }

  const sizeHint = size ? `\n\nTarget output dimensions: ${size} (approximate).` : ""
  const userText = `${prompt}${sizeHint}`

  const results: RawImage[] = []
  const variants = Math.max(1, Math.min(n, 4))
  for (let i = 0; i < variants; i++) {
    const body = {
      model: DEFAULTS.remoteModel,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: userText }, ...refParts],
        },
      ],
    }
    const ctrl = new AbortController()
    const handle = setTimeout(() => ctrl.abort(), 240_000)
    let res: Response
    try {
      res = await fetch(DEFAULTS.remoteEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${DEFAULTS.remoteApiKey}`,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })
    } finally {
      clearTimeout(handle)
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new Error(
        `image_edit(gemini-3-pro-image-preview): HTTP ${res.status} from ${DEFAULTS.remoteEndpoint}` +
          diagnoseHttpFailure(res.status, DEFAULTS.remoteEndpoint) +
          `: ${text.slice(0, 500)}`,
      )
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    const content = json.choices?.[0]?.message?.content ?? ""
    const parsed = parseGeminiImageContent(content)
    if (!parsed) {
      throw new Error(
        `image_edit(gemini-3-pro-image-preview): no data:image/*;base64,... payload in assistant content. First 200 chars: ${content.slice(0, 200)}`,
      )
    }
    results.push({ b64: parsed.b64, mime: parsed.mime })
  }
  return results
}

export default tool({
  description:
    "Edit / compose one or more reference images into a new PNG using a local OpenAI-compatible " +
    "/v1/images/edits endpoint (multipart). Pass `referenceImagePaths` (absolute or run-relative " +
    "paths to existing reference images, usually under research/assets/) and a `prompt`. The " +
    "output PNG is saved under artifacts/edits/ with a sidecar JSON recording every reference. " +
    "Designer should prefer image_edit over image_generate whenever a reference asset exists " +
    "and is marked `allowed_for_edit: true` in research/assets/manifest.json.",
  args: {
    runId: tool.schema.string().describe("Harness run identifier"),
    runDir: tool.schema
      .string()
      .describe(
        "Absolute path to the run directory (paths.runDir from run_init response). " +
        "The tool writes edited images to <runDir>/artifacts/edits/.",
      ),
    id: tool.schema
      .string()
      .describe(
        "Stable identifier for this edited image (e.g. '01-logo-application-poster'). Used in the saved filename.",
      ),
    purpose: tool.schema
      .string()
      .describe("Short human-readable purpose, e.g. 'Logo application poster (PNG #01)'"),
    prompt: tool.schema
      .string()
      .describe(
        "Edit instruction. Describe the composition, layout, palette, on-image text, and how the references should be respected (geometry / palette / framing).",
      ),
    referenceImagePaths: tool.schema
      .array(tool.schema.string())
      .describe(
        "One or more paths to reference images. May be absolute, project-relative, or run-relative (e.g. 'research/assets/official-logo.png'). At least one is required.",
      ),
    maskPath: tool.schema
      .string()
      .optional()
      .describe("Optional path to a mask PNG (1-channel alpha). Areas with alpha=0 are edited."),
    size: tool.schema
      .string()
      .optional()
      .describe(
        `Image size, one of: ${[...VALID_SIZES].join(", ")}. Default: ${DEFAULTS.size}`,
      ),
    count: tool.schema
      .number()
      .optional()
      .describe("Number of variants to produce (1–4). Default 1."),
    provider: tool.schema
      .string()
      .optional()
      .describe(
        `Image model to use. One of: ${KNOWN_PROVIDERS.join(", ")}. ` +
          `Default: ${DEFAULTS.provider}. ` +
          `'gpt-image-2' uses the local /v1/images/edits multipart endpoint (supports mask, PNG output). ` +
          `'gemini-3-pro-image-preview' uses the remote /v1/chat/completions endpoint ` +
          `(faster, JPEG saved as .png; does NOT support mask; rejects SVG references).`,
      ),
  },
  async execute(args) {
    // Self-heal: if OpenCode was launched without sourcing .env, load it from
    // disk now so the tool can still reach the configured endpoints/keys.
    // No-op when the launcher already populated process.env.
    ensureDotEnvLoaded()

    const id = sanitizeId(args.id)
    const size = args.size || DEFAULTS.size
    if (!VALID_SIZES.has(size)) {
      throw new Error(
        `image_edit: invalid size "${size}". Allowed: ${[...VALID_SIZES].join(", ")}`,
      )
    }
    const count = args.count ?? 1
    if (!Number.isInteger(count) || count < 1 || count > 4) {
      throw new Error(`image_edit: count must be an integer 1..4`)
    }
    if (!Array.isArray(args.referenceImagePaths) || args.referenceImagePaths.length === 0) {
      throw new Error(`image_edit: referenceImagePaths must contain at least one path`)
    }
    const provider = (args.provider || DEFAULTS.provider) as Provider
    if (!KNOWN_PROVIDERS.includes(provider)) {
      throw new Error(
        `image_edit: unknown provider "${provider}". Allowed: ${KNOWN_PROVIDERS.join(", ")}`,
      )
    }
    if (provider === PROVIDER_GEMINI && args.maskPath) {
      throw new Error(
        `image_edit(gemini-3-pro-image-preview): mask is not supported by the chat.completions ` +
          `endpoint. Either omit maskPath or call with provider="gpt-image-2".`,
      )
    }

    const runDir = args.runDir
    const artifactsDir = path.join(runDir, "artifacts")
    const editsDir = path.join(artifactsDir, "edits")
    await fs.mkdir(editsDir, { recursive: true })

    // Resolve every reference path against the run dir / project root.
    const resolvedRefs: Array<{ path: string; sha256: string; bytes: number }> = []
    const resolvedRefPaths: string[] = []
    for (const rawRef of args.referenceImagePaths) {
      const candidates = [
        rawRef,
        path.join(runDir, rawRef),
        path.join(process.cwd(), rawRef),
      ]
      let found: string | null = null
      for (const c of candidates) {
        try {
          const s = await fs.stat(c)
          if (s.isFile() && s.size > 0) {
            found = c
            break
          }
        } catch {
          // try next candidate
        }
      }
      if (!found) {
        throw new Error(
          `image_edit: reference image not found at any of: ${candidates.join(" | ")}`,
        )
      }
      const buf = await fs.readFile(found)
      resolvedRefs.push({
        path: found,
        sha256: createHash("sha256").update(buf).digest("hex"),
        bytes: buf.length,
      })
      resolvedRefPaths.push(found)
    }
    let resolvedMask: string | undefined
    if (args.maskPath) {
      const candidates = [
        args.maskPath,
        path.join(runDir, args.maskPath),
        path.join(process.cwd(), args.maskPath),
      ]
      for (const c of candidates) {
        try {
          const s = await fs.stat(c)
          if (s.isFile() && s.size > 0) {
            resolvedMask = c
            break
          }
        } catch {
          // try next
        }
      }
      if (!resolvedMask) {
        throw new Error(`image_edit: mask not found at any of: ${candidates.join(" | ")}`)
      }
    }

    const backend = DEFAULTS.backend
    const items: EditedImage[] = []

    if (backend === "mock") {
      const buf = Buffer.from(PLACEHOLDER_PNG_BASE64, "base64")
      for (let i = 0; i < count; i++) {
        const suffix = count > 1 ? `-${i + 1}` : ""
        const fileName = `${id}${suffix}.png`
        const file = path.join(editsDir, fileName)
        const relativePath = `edits/${fileName}`
        // Preserve any prior revision under artifacts/_revisions/r<N>/.
        const prevRevision = await archivePreviousIfExists(artifactsDir, relativePath)
        const revision = prevRevision + 1
        await fs.writeFile(file, buf)
        const sidecar = {
          backend: "mock",
          tool: "image_edit",
          id,
          purpose: args.purpose,
          prompt: args.prompt,
          size,
          file: fileName,
          revision,
          references: resolvedRefs,
          mask: resolvedMask ?? null,
          mime: "image/png",
          note:
            "Mock backend: 1×1 PNG placeholder; re-run with DESIGN_IMAGE_BACKEND=codex for a real edit.",
        }
        await fs.writeFile(`${file}.json`, JSON.stringify(sidecar, null, 2), "utf8")
        items.push({
          id,
          file,
          relativePath,
          size,
          prompt: args.prompt,
          references: resolvedRefs,
          sha256: createHash("sha256").update(buf).digest("hex"),
          mime: "image/png",
        })
      }
      return JSON.stringify({ ok: true, backend, items }, null, 2)
    }

    if (backend !== "codex") {
      throw new Error(
        `image_edit: unsupported DESIGN_IMAGE_BACKEND="${backend}". Use 'codex' or 'mock'.`,
      )
    }

    const results: RawImage[] =
      provider === PROVIDER_GEMINI
        ? await callGeminiEditBackend(args.prompt, size, count, resolvedRefPaths)
        : await callCodexEditBackend(args.prompt, size, count, resolvedRefPaths, resolvedMask)

    const modelUsed = provider === PROVIDER_GEMINI ? DEFAULTS.remoteModel : DEFAULTS.model

    for (let i = 0; i < results.length; i++) {
      const r = results[i]
      let outBuf: Buffer
      let upstreamMime = r.mime || "image/png"
      if (r.b64) {
        outBuf = Buffer.from(r.b64, "base64")
      } else if (r.url) {
        const dl = await downloadUrl(r.url)
        outBuf = dl.buf
        upstreamMime = dl.mime
      } else {
        throw new Error(
          `image_edit(${provider}): response item ${i} has neither b64_json nor url`,
        )
      }
      const magic = sniffImageMagic(outBuf)
      if (!magic) {
        throw new Error(
          `image_edit(${provider}): response item ${i} did not decode to a recognised image format. First bytes: ${outBuf.subarray(0, 8).toString("hex")}`,
        )
      }
      const suffix = results.length > 1 ? `-${i + 1}` : ""
      const fileName = `${id}${suffix}.png`
      const file = path.join(editsDir, fileName)
      const relativePath = `edits/${fileName}`
      // Preserve any prior revision under artifacts/_revisions/r<N>/ so v1 is
      // not lost when Critic rejects v1 and Designer re-renders v2.
      const prevRevision = await archivePreviousIfExists(artifactsDir, relativePath)
      const revision = prevRevision + 1
      await fs.writeFile(file, outBuf)

      const sidecar = {
        tool: "image_edit",
        id,
        purpose: args.purpose,
        prompt: args.prompt,
        size,
        backend,
        provider,
        model: modelUsed,
        generated_at: new Date().toISOString(),
        file: fileName,
        revision,
        references: resolvedRefs,
        mask: resolvedMask ?? null,
        upstream_mime: upstreamMime,
        sniffed_format: magic,
        saved_mime: "image/png",
      }
      await fs.writeFile(`${file}.json`, JSON.stringify(sidecar, null, 2), "utf8")

      items.push({
        id,
        file,
        relativePath,
        size,
        prompt: args.prompt,
        references: resolvedRefs,
        sha256: createHash("sha256").update(outBuf).digest("hex"),
        mime: "image/png",
      })
    }

    return JSON.stringify({ ok: true, backend, provider, items }, null, 2)
  },
})
