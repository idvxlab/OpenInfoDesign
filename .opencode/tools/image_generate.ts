/**
 * image_generate — Text-to-image generation tool for the AI Design Agent Harness.
 *
 * Providers (selectable per call via the `provider` arg or via DESIGN_IMAGE_PROVIDER)
 * ---------------------------------------------------------------------------------
 *   "gpt-image-2"               — Local OpenAI-compatible /v1/images/generations
 *                                 (POST JSON; expects { data: [{ b64_json | url }] })
 *                                 ~75 s / image. Returns PNG bytes.
 *   "gemini-3-pro-image-preview" — Remote OpenAI-compatible /v1/chat/completions
 *                                 (POST JSON; image returned inline as
 *                                  ![image](data:image/jpeg;base64,...)).
 *                                 ~20 s / image. Returns JPEG bytes (saved as .png
 *                                 to preserve the deliverable .png filename
 *                                 contract; browsers sniff by magic bytes).
 *
 * Backends
 * --------
 *   "codex"  — Real network call for either provider. Default.
 *   "mock"   — Skip the network; write a 1×1 PNG placeholder + sidecar. CI/unit tests.
 *
 * Environment
 * -----------
 *   DESIGN_IMAGE_BACKEND          codex | mock         (default: codex)
 *   DESIGN_IMAGE_PROVIDER         gpt-image-2 | gemini-3-pro-image-preview
 *                                                       (default: gpt-image-2)
 *   DESIGN_IMAGE_ENDPOINT         gpt-image-2 endpoint (default: https://api.openai.com/v1/images/generations)
 *   DESIGN_IMAGE_API_KEY          gpt-image-2 bearer   (required for "codex" backend)
 *   DESIGN_IMAGE_MODEL            gpt-image-2 model    (default: gpt-image-1)
 *   DESIGN_IMAGE_REMOTE_ENDPOINT  gemini endpoint      (required when provider=gemini-3-pro-image-preview)
 *   DESIGN_IMAGE_REMOTE_API_KEY   gemini bearer        (required when provider=gemini-3-pro-image-preview)
 *   DESIGN_IMAGE_REMOTE_MODEL     gemini model         (default: gemini-3-pro-image-preview)
 *   DESIGN_IMAGE_DEFAULT_SIZE     size string          (default: 1024x1024)
 *
 * On success returns JSON:
 *   { ok: true, backend, provider, items: [{ id, file, size, prompt, sha256, mime }] }
 *
 * On failure throws — Designer prompt expects to catch via tool error and either
 * retry with a refined prompt or post a status message on the bus.
 */

import { tool } from "@opencode-ai/plugin"
import fs from "node:fs/promises"
import fsSync from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"

// The run directory (HARNESS_ROOT/runs/<runId>) is now passed explicitly via
// args.runDir (computed once by run_init and threaded through all tool calls).
// This ensures a single source of truth: run_init resolves the absolute path,
// and every downstream tool uses what it was given — no independent path
// computation needed here.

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
 * This makes image_generate / image_edit succeed regardless of how OpenCode
 * was started, satisfying the "image tool calls will always succeed" contract.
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

const DEFAULTS = {
  // Lazy getters: re-read process.env on each access so values set after
  // module load (e.g. when OpenCode imports the tool before the launcher
  // has fully propagated .env) are picked up. Avoids stale "" caches that
  // produced "missing remote API key" errors when the gemini provider was
  // selected on first call.
  get backend() {
    return process.env.DESIGN_IMAGE_BACKEND || "codex"
  },
  get provider(): Provider {
    return (process.env.DESIGN_IMAGE_PROVIDER || PROVIDER_GPT) as Provider
  },
  // gpt-image-2 (OpenAI-compatible /v1/images/generations)
  get endpoint() {
    return process.env.DESIGN_IMAGE_ENDPOINT || "https://api.openai.com/v1/images/generations"
  },
  get apiKey() {
    return process.env.DESIGN_IMAGE_API_KEY || ""
  },
  get model() {
    return process.env.DESIGN_IMAGE_MODEL || "gpt-image-1"
  },
  // gemini-3-pro-image-preview (OpenAI-compatible /v1/chat/completions)
  get remoteEndpoint() {
    return process.env.DESIGN_IMAGE_REMOTE_ENDPOINT || ""
  },
  get remoteApiKey() {
    // Fall back to the gpt-image-2 key if the remote-specific one is unset —
    // many local routers (e.g. the harness's codex router) accept one bearer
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

// The live gpt-image-2 backend enforces a minimum pixel budget; anything below
// 1024×1024 returns HTTP 400 "below the current minimum pixel budget". We mirror
// that constraint here so the tool fails fast with a clear message instead of
// surfacing an opaque upstream error to the Designer.
const VALID_SIZES = new Set([
  "1024x1024",
  "1024x1792",
  "1792x1024",
  "1024x1536",
  "1536x1024",
  "2048x2048",
])

type GeneratedImage = {
  id: string
  /** Absolute / project-relative path on disk, e.g. .design-harness/runs/<id>/artifacts/generated-images/poster-hero.png */
  file: string
  /** Path that HTML/SVG deliverables must use as src="..." (relative to artifacts/), e.g. generated-images/poster-hero.png */
  relativePath: string
  size: string
  prompt: string
  negative_prompt?: string
  sha256: string
  mime: string
}

// 1×1 transparent PNG fallback used by the mock backend.
const PLACEHOLDER_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="

// Subdirectory under artifacts/ that holds prior-round versions when a deliverable
// is re-rendered during a revision round. The canonical file at the live path is
// ALWAYS the latest version; older revisions are preserved here so reviewers can
// compare v1 vs. v2 (Critic may reject v2 even if v1 looked acceptable, etc.).
const REVISIONS_SUBDIR = "_revisions"

/**
 * If `<artifactsDir>/<relPath>` already exists, move it (and its sidecar JSON)
 * into `<artifactsDir>/_revisions/r<prevRevision>/<relPath>`. Returns the prior
 * revision number (0 if no file existed, so the caller can compute `revision`).
 *
 * The prior revision is read from the existing sidecar's `revision` field (the
 * sidecar contract; see the sidecar object written below). If the sidecar is
 * missing or malformed, we assume the existing file was revision 1.
 *
 * This makes the rendering tools idempotent across revision rounds WITHOUT
 * losing data: when Critic rejects v1 and Designer re-runs image_generate with
 * the same `id`, v1 lands in `_revisions/r1/` and v2 takes the live path.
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

function sanitizeId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80) || `img-${Date.now()}`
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

// The live gpt-image-2 backend occasionally responds with HTTP 502 +
// "stream disconnected before completion" under load. These are transient and
// resolve on retry. We retry only on 5xx and network errors (NOT on 4xx, which
// are deterministic upstream rejections like invalid size).
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504])

/**
 * Produce a short hint appended to the HTTP error so the operator knows
 * whether to blame the router (5xx after retries) vs. the request (4xx).
 * For 5xx against a `127.0.0.1` / `localhost` endpoint we explicitly call
 * out that the LOCAL ROUTER's upstream is down (the router itself answered,
 * but its backing service didn't), and suggest the canonical fallbacks.
 */
function diagnoseHttpFailure(status: number, endpoint: string): string {
  const isLocal = /(^|\/\/)(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|\/|$)/.test(endpoint)
  if (status === 502 || status === 503 || status === 504) {
    if (isLocal) {
      return (
        ` — the local router is up but its upstream returned ${status}. ` +
        `This is a router/backend issue (not a config error in the harness). ` +
        `Fixes: (a) restart the router serving this endpoint; ` +
        `(b) switch DESIGN_IMAGE_ENDPOINT (and DESIGN_IMAGE_EDIT_ENDPOINT / DESIGN_IMAGE_API_KEY) ` +
        `to OpenAI's hosted https://api.openai.com/v1/images/* with an OpenAI key; ` +
        `or (c) call the tool with provider="gemini-3-pro-image-preview" so it uses DESIGN_IMAGE_REMOTE_ENDPOINT instead`
      )
    }
    return ` — upstream returned ${status} after retries; the remote provider is having a bad gateway / availability issue. Try again later`
  }
  if (status === 401 || status === 403) {
    return ` — auth failure (${status}); check DESIGN_IMAGE_API_KEY in .env and re-launch via ./bin/start.sh so OpenCode sees the new value`
  }
  if (status === 404) {
    return ` — 404 usually means DESIGN_IMAGE_ENDPOINT path is wrong (expected .../v1/images/generations) or the router does not expose this model under that path`
  }
  if (status === 400) {
    return ` — 400 typically means the request body was rejected (size/model/prompt). See the upstream body below`
  }
  return ""
}

async function postJsonWithRetry(
  url: string,
  body: unknown,
  apiKey: string,
  timeoutMs: number,
  maxAttempts: number,
  label: string,
): Promise<Response> {
  let lastErr: unknown = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
        },
        timeoutMs,
      )
      if (res.ok) return res
      if (!RETRY_STATUSES.has(res.status) || attempt === maxAttempts) {
        return res
      }
      // Drain body to free the socket before retrying.
      await res.text().catch(() => "")
      const backoff = 500 * 2 ** (attempt - 1)
      await new Promise((r) => setTimeout(r, backoff))
      console.warn(
        `[${label}] HTTP ${res.status}; retrying in ${backoff}ms (attempt ${attempt}/${maxAttempts - 1})`,
      )
    } catch (e) {
      lastErr = e
      if (attempt === maxAttempts) throw e
      const backoff = 500 * 2 ** (attempt - 1)
      console.warn(
        `[${label}] network error: ${(e as Error).message}; retrying in ${backoff}ms (attempt ${attempt}/${maxAttempts - 1})`,
      )
      await new Promise((r) => setTimeout(r, backoff))
    }
  }
  if (lastErr) throw lastErr
  throw new Error(`[${label}] exhausted ${maxAttempts} attempts without a response`)
}

type RawImage = { b64?: string; url?: string; mime?: string }

async function callCodexBackend(
  prompt: string,
  size: string,
  n: number,
  negativePrompt: string | undefined,
  background: string | undefined,
  quality: string | undefined,
): Promise<RawImage[]> {
  const body: Record<string, unknown> = {
    model: DEFAULTS.model,
    prompt: negativePrompt
      ? `${prompt}\n\nNEGATIVE / AVOID: ${negativePrompt}`
      : prompt,
    n: Math.max(1, Math.min(n, 4)),
    size,
  }
  if (background) body.background = background
  if (quality) body.quality = quality

  const res = await postJsonWithRetry(
    DEFAULTS.endpoint,
    body,
    DEFAULTS.apiKey,
    180_000,
    3,
    "image_generate(gpt-image-2)",
  )

  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw new Error(
      `image_generate(gpt-image-2): HTTP ${res.status} from ${DEFAULTS.endpoint}` +
        diagnoseHttpFailure(res.status, DEFAULTS.endpoint) +
        `: ${text.slice(0, 500)}`,
    )
  }
  const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> }
  if (!json.data || !Array.isArray(json.data) || json.data.length === 0) {
    throw new Error(
      `image_generate(gpt-image-2): malformed response, expected non-empty 'data' array. Got: ${JSON.stringify(json).slice(0, 500)}`,
    )
  }
  return json.data.map((d) => ({ b64: d.b64_json, url: d.url, mime: "image/png" }))
}

/**
 * Extract base64-encoded image bytes from a Gemini chat.completions response.
 * The model returns content like `![image](data:image/jpeg;base64,/9j/...)`.
 * We pick up the first data URI in the string.
 */
function parseGeminiImageContent(content: string): { b64: string; mime: string } | null {
  const m = content.match(/data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/)
  if (!m) return null
  return { mime: m[1], b64: m[2] }
}

async function callGeminiBackend(
  prompt: string,
  size: string,
  n: number,
  negativePrompt: string | undefined,
): Promise<RawImage[]> {
  if (!DEFAULTS.remoteApiKey) {
    throw new Error(
      "image_generate(gemini-3-pro-image-preview): missing remote API key. " +
        "Set DESIGN_IMAGE_REMOTE_API_KEY (or DESIGN_IMAGE_API_KEY as fallback) in .env. " +
        "If you set it but still see this, the launcher did not propagate .env into " +
        "OpenCode's process — re-launch via ./bin/start.sh (or bin/start.ps1), or run " +
        "`set -a && source .env && set +a && opencode`. The headless runner does this " +
        "automatically via process.loadEnvFile('.env').",
    )
  }
  if (!DEFAULTS.remoteEndpoint) {
    throw new Error(
      "image_generate(gemini-3-pro-image-preview): missing remote endpoint. " +
        "Set DESIGN_IMAGE_REMOTE_ENDPOINT in .env (e.g. https://your-router/v1/chat/completions). " +
        "Re-launch via ./bin/start.sh so the var is in OpenCode's process env.",
    )
  }

  // Gemini's chat.completions path has no native n / size parameters; we encode
  // the size as a textual hint and call once per variant.
  const sizeHint = size ? `\n\nTarget dimensions: ${size} (approximate, square or as close as possible).` : ""
  const negativeHint = negativePrompt ? `\n\nNEGATIVE / AVOID: ${negativePrompt}` : ""
  const userPrompt = `${prompt}${sizeHint}${negativeHint}`

  const results: RawImage[] = []
  const variants = Math.max(1, Math.min(n, 4))
  for (let i = 0; i < variants; i++) {
    const body = {
      model: DEFAULTS.remoteModel,
      messages: [{ role: "user", content: userPrompt }],
    }
    const res = await postJsonWithRetry(
      DEFAULTS.remoteEndpoint,
      body,
      DEFAULTS.remoteApiKey,
      180_000,
      3,
      `image_generate(gemini-3-pro-image-preview)#${i + 1}`,
    )
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new Error(
        `image_generate(gemini-3-pro-image-preview): HTTP ${res.status} from ${DEFAULTS.remoteEndpoint}` +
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
        `image_generate(gemini-3-pro-image-preview): no data:image/*;base64,... payload in assistant content. First 200 chars: ${content.slice(0, 200)}`,
      )
    }
    results.push({ b64: parsed.b64, mime: parsed.mime })
  }
  return results
}

async function downloadUrl(url: string): Promise<{ buf: Buffer; mime: string }> {
  const r = await fetchWithTimeout(url, {}, 60_000)
  if (!r.ok) throw new Error(`image_generate: failed to download ${url} — HTTP ${r.status}`)
  const buf = Buffer.from(await r.arrayBuffer())
  const mime = r.headers.get("content-type") || "image/png"
  return { buf, mime }
}

export default tool({
  description:
    "Generate one or more images from a text prompt and save them under the run's artifacts/generated-images/ directory. " +
    "Returns the file paths so HTML/SVG deliverables can reference them. " +
    "Designer is the primary caller; other agents must not invoke this.",
  args: {
    runId: tool.schema.string().describe("Harness run identifier"),
    runDir: tool.schema
      .string()
      .describe(
        "Absolute path to the run directory (paths.runDir from run_init response). " +
        "The tool writes images to <runDir>/artifacts/generated-images/.",
      ),
    id: tool.schema
      .string()
      .describe(
        "Stable identifier for this image (e.g. 'poster-hero', 'moodboard-1'). Used in the saved filename.",
      ),
    purpose: tool.schema
      .string()
      .describe("Short human-readable purpose, e.g. 'Hero image for poster.html'"),
    prompt: tool.schema.string().describe("The text-to-image prompt"),
    negativePrompt: tool.schema
      .string()
      .optional()
      .describe(
        "Optional negative prompt. Will be appended as an 'AVOID' clause for backends that don't support a native negative field.",
      ),
    size: tool.schema
      .string()
      .optional()
      .describe(
        `Image size, one of: ${[...VALID_SIZES].join(", ")}. Default: ${DEFAULTS.size}`,
      ),
    count: tool.schema
      .number()
      .optional()
      .describe("Number of variants to generate (1–4). Default 1."),
    background: tool.schema
      .string()
      .optional()
      .describe("Optional background hint (e.g. 'transparent', 'opaque') passed to the backend"),
    quality: tool.schema
      .string()
      .optional()
      .describe("Optional quality hint (e.g. 'standard', 'hd', 'high')"),
    provider: tool.schema
      .string()
      .optional()
      .describe(
        `Image model to use. One of: ${KNOWN_PROVIDERS.join(", ")}. ` +
          `Default: ${DEFAULTS.provider}. ` +
          `'gpt-image-2' uses the local /v1/images/generations endpoint (~75s, PNG). ` +
          `'gemini-3-pro-image-preview' uses the remote /v1/chat/completions endpoint (~20s, JPEG saved as .png).`,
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
        `image_generate: invalid size "${size}". Allowed: ${[...VALID_SIZES].join(", ")}`,
      )
    }
    const count = args.count ?? 1
    if (!Number.isInteger(count) || count < 1 || count > 4) {
      throw new Error(`image_generate: count must be an integer 1..4`)
    }

    const provider = (args.provider || DEFAULTS.provider) as Provider
    if (!KNOWN_PROVIDERS.includes(provider)) {
      throw new Error(
        `image_generate: unknown provider "${provider}". Allowed: ${KNOWN_PROVIDERS.join(", ")}`,
      )
    }

    const artifactsDir = path.join(args.runDir, "artifacts")
    const outDir = path.join(artifactsDir, "generated-images")
    await fs.mkdir(outDir, { recursive: true })

    const backend = DEFAULTS.backend
    const items: GeneratedImage[] = []

    if (backend === "mock") {
      // Mock backend writes a 1×1 PNG placeholder so the deliverable manifest's
      // PNG requirements remain satisfied. A sidecar JSON records the original
      // prompt so the run is fully reproducible against a real backend later.
      const buf = Buffer.from(PLACEHOLDER_PNG_BASE64, "base64")
      for (let i = 0; i < count; i++) {
        const suffix = count > 1 ? `-${i + 1}` : ""
        const fileName = `${id}${suffix}.png`
        const file = path.join(outDir, fileName)
        const relativePath = `generated-images/${fileName}`
        // Preserve any prior revision under artifacts/_revisions/r<N>/.
        const prevRevision = await archivePreviousIfExists(artifactsDir, relativePath)
        const revision = prevRevision + 1
        await fs.writeFile(file, buf)
        const sidecar = {
          tool: "image_generate",
          backend: "mock",
          provider,
          id,
          purpose: args.purpose,
          prompt: args.prompt,
          negative_prompt: args.negativePrompt,
          size,
          file: fileName,
          revision,
          // image_generate has no references by definition; Critic uses this to
          // distinguish edited vs. generated outputs when scoring reference_grounding.
          references: [],
          mime: "image/png",
          note: "Mock backend: 1×1 PNG placeholder; re-run with DESIGN_IMAGE_BACKEND=codex for a real generation.",
        }
        await fs.writeFile(`${file}.json`, JSON.stringify(sidecar, null, 2), "utf8")
        items.push({
          id,
          file,
          relativePath,
          size,
          prompt: args.prompt,
          negative_prompt: args.negativePrompt,
          sha256: createHash("sha256").update(buf).digest("hex"),
          mime: "image/png",
        })
      }
      return JSON.stringify({ ok: true, backend, provider, items }, null, 2)
    }

    if (backend !== "codex") {
      throw new Error(
        `image_generate: unsupported DESIGN_IMAGE_BACKEND="${backend}". Use 'codex' or 'mock'.`,
      )
    }

    const results: RawImage[] =
      provider === PROVIDER_GEMINI
        ? await callGeminiBackend(args.prompt, size, count, args.negativePrompt)
        : await callCodexBackend(
            args.prompt,
            size,
            count,
            args.negativePrompt,
            args.background,
            args.quality,
          )

    const modelUsed = provider === PROVIDER_GEMINI ? DEFAULTS.remoteModel : DEFAULTS.model

    for (let i = 0; i < results.length; i++) {
      const r = results[i]
      let buf: Buffer
      let upstreamMime = r.mime || "image/png"
      if (r.b64) {
        buf = Buffer.from(r.b64, "base64")
      } else if (r.url) {
        const dl = await downloadUrl(r.url)
        buf = dl.buf
        upstreamMime = dl.mime
      } else {
        throw new Error(
          `image_generate(${provider}): response item ${i} has neither b64_json nor url`,
        )
      }
      // Validate magic bytes so we fail fast on any malformed bytes rather than
      // saving a broken file. Browsers sniff by magic bytes, so we keep the
      // .png filename contract regardless of actual content type (PNG vs JPEG).
      const magic = sniffImageMagic(buf)
      if (!magic) {
        throw new Error(
          `image_generate(${provider}): response item ${i} did not decode to a recognised image format. First bytes: ${buf.subarray(0, 8).toString("hex")}`,
        )
      }
      // We always save with the .png extension so the deliverable manifest's
      // PNG file-name contract is satisfied. The actual upstream MIME and the
      // sniffed format are preserved in the sidecar JSON for traceability.
      const suffix = results.length > 1 ? `-${i + 1}` : ""
      const fileName = `${id}${suffix}.png`
      const file = path.join(outDir, fileName)
      const relativePath = `generated-images/${fileName}`
      // Preserve any prior revision under artifacts/_revisions/r<N>/ so v1 is
      // not lost when Critic rejects v1 and Designer re-renders v2.
      const prevRevision = await archivePreviousIfExists(artifactsDir, relativePath)
      const revision = prevRevision + 1
      await fs.writeFile(file, buf)

      // Sidecar JSON with prompt + metadata, useful for Critic and re-runs.
      const sidecar = {
        tool: "image_generate",
        id,
        purpose: args.purpose,
        prompt: args.prompt,
        negative_prompt: args.negativePrompt,
        size,
        backend,
        provider,
        model: modelUsed,
        generated_at: new Date().toISOString(),
        file: fileName,
        revision,
        // No references for text-to-image; Critic uses this absence (combined with
        // the asset library) to compute reference_grounding.
        references: [],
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
        negative_prompt: args.negativePrompt,
        sha256: createHash("sha256").update(buf).digest("hex"),
        mime: "image/png",
      })
    }

    return JSON.stringify({ ok: true, backend, provider, items }, null, 2)
  },
})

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
