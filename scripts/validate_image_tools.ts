/**
 * scripts/validate_image_tools.ts — End-to-end validation that the
 * image_generate and image_edit tools work correctly for BOTH providers:
 *
 *   1. gpt-image-2                  (local /v1/images/generations + /v1/images/edits)
 *   2. gemini-3-pro-image-preview   (remote /v1/chat/completions)
 *
 * For each case we:
 *   - Call the tool's `execute` directly (bypassing the agent runtime).
 *   - Parse the JSON return value.
 *   - Check the file exists on disk and is non-empty.
 *   - Sniff the bytes to confirm they are a valid PNG / JPEG / WebP / GIF.
 *   - Parse the sidecar JSON and verify tool/provider/refs/sniffed_format.
 *
 * We ALSO assert the negative paths:
 *   - Gemini rejects an SVG reference (clean error from our tool layer).
 *   - Gemini rejects maskPath (clean error from our tool layer).
 *   - Unknown provider yields a clean error.
 *
 * Run with:
 *   npx tsx scripts/validate_image_tools.ts
 *
 * Exits non-zero on the first failure. Prints a summary at the end.
 */

import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)

// --- Minimal .env loader (we don't want a dotenv dependency just for this) ---
async function loadDotEnv(): Promise<void> {
  try {
    const raw = await fs.readFile(path.join(ROOT, ".env"), "utf8")
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      const eq = trimmed.indexOf("=")
      if (eq < 0) continue
      const k = trimmed.slice(0, eq).trim()
      let v = trimmed.slice(eq + 1).trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1)
      }
      if (!process.env[k]) process.env[k] = v
    }
  } catch {
    // ignore — env is optional
  }
}
await loadDotEnv()

process.env.DESIGN_IMAGE_BACKEND = process.env.DESIGN_IMAGE_BACKEND ?? "codex"
process.env.DESIGN_HARNESS_ROOT = process.env.DESIGN_HARNESS_ROOT ?? ".design-harness"
// validate_image_tools artifacts live under outputs/_tests/validate-image-tools
// so they never collide with — or clutter — real production runs.
process.env.DESIGN_OUTPUTS_ROOT =
  process.env.DESIGN_OUTPUTS_ROOT ?? "outputs/_tests/validate-image-tools"

const TOOL_DIR = path.join(ROOT, ".opencode", "tools")

type Tool = {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx?: unknown): Promise<unknown>
}

async function loadDefault(file: string): Promise<Tool> {
  const mod = (await import(path.join(TOOL_DIR, file))) as { default: Tool }
  return mod.default
}

function sniff(buf: Buffer): "png" | "jpeg" | "webp" | "gif" | null {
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

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

type CaseResult = { name: string; ok: boolean; ms: number; detail: string }
const results: CaseResult[] = []

async function runCase(name: string, fn: () => Promise<string>): Promise<void> {
  console.log(`\n→ ${name}`)
  const t0 = Date.now()
  try {
    const detail = await fn()
    const ms = Date.now() - t0
    console.log(`  ✓ ${name}  (${(ms / 1000).toFixed(1)}s)  ${detail}`)
    results.push({ name, ok: true, ms, detail })
  } catch (e) {
    const ms = Date.now() - t0
    const detail = `${(e as Error).name}: ${(e as Error).message}`
    console.error(`  ✗ ${name}  (${(ms / 1000).toFixed(1)}s)  ${detail}`)
    results.push({ name, ok: false, ms, detail })
  }
}

async function assertImageOutput(
  json: string,
  expectedTool: "image_generate" | "image_edit",
  expectedProvider: string,
): Promise<string> {
  const obj = JSON.parse(json) as {
    ok?: boolean
    backend?: string
    provider?: string
    items?: Array<{ file: string; sha256?: string; relativePath?: string }>
  }
  if (!obj.ok) throw new Error(`tool returned ok=false: ${json.slice(0, 300)}`)
  if (obj.provider !== expectedProvider) {
    throw new Error(`return.provider="${obj.provider}", expected "${expectedProvider}"`)
  }
  if (!Array.isArray(obj.items) || obj.items.length === 0) throw new Error("empty items")
  const item = obj.items[0]
  const stat = await fs.stat(item.file)
  if (stat.size === 0) throw new Error(`output file is 0 bytes: ${item.file}`)
  if (stat.size < 1_000) throw new Error(`output suspiciously small (${stat.size} bytes): ${item.file}`)
  const buf = await fs.readFile(item.file)
  const kind = sniff(buf)
  if (!kind) {
    throw new Error(
      `output is not a recognised image: ${item.file}; head=${buf.subarray(0, 8).toString("hex")}`,
    )
  }
  const sidecarRaw = await fs.readFile(`${item.file}.json`, "utf8")
  const sidecar = JSON.parse(sidecarRaw) as {
    tool?: string
    provider?: string
    references?: Array<unknown>
    sniffed_format?: string
    upstream_mime?: string
  }
  if (sidecar.tool !== expectedTool) {
    throw new Error(`sidecar.tool="${sidecar.tool}", expected "${expectedTool}"`)
  }
  if (sidecar.provider !== expectedProvider) {
    throw new Error(`sidecar.provider="${sidecar.provider}", expected "${expectedProvider}"`)
  }
  if (sidecar.sniffed_format !== kind) {
    throw new Error(`sidecar.sniffed_format="${sidecar.sniffed_format}", actual="${kind}"`)
  }
  if (expectedTool === "image_edit") {
    if (!Array.isArray(sidecar.references) || sidecar.references.length === 0) {
      throw new Error("sidecar.references should be non-empty for image_edit")
    }
  }
  return `provider=${obj.provider} sniffed=${kind} bytes=${stat.size} file=${path.basename(item.file)}`
}

const REF_PNG = path.resolve("sii_logo.jpeg")
const REF_SVG = path.resolve("outputs/runs/2026-05-18T15-46-55-605Z/final/artifacts/logo-extension.svg")

const imageGenerate = await loadDefault("image_generate.ts")
const imageEdit = await loadDefault("image_edit.ts")
const runInit = await loadDefault("run_init.ts")

const init = JSON.parse(
  (await runInit.execute({
    brief: "validate_image_tools: dual-provider image tool validation.",
    runIdOverride: `validate-${Date.now()}`,
  })) as string,
) as { runId: string; runDir: string }
const RUN_ID = init.runId

console.log(`run_id           = ${RUN_ID}`)
console.log(`run_dir          = ${init.runDir}`)
console.log(`ref_jpeg         = ${REF_PNG} (exists=${await fileExists(REF_PNG)})`)
console.log(`ref_svg          = ${REF_SVG} (exists=${await fileExists(REF_SVG)})`)
console.log(`backend          = ${process.env.DESIGN_IMAGE_BACKEND}`)
console.log(`provider default = ${process.env.DESIGN_IMAGE_PROVIDER || "gpt-image-2"}`)
console.log(`remote endpoint  = ${process.env.DESIGN_IMAGE_REMOTE_ENDPOINT || "(unset)"}`)
console.log(
  `remote api key   = ${(process.env.DESIGN_IMAGE_REMOTE_API_KEY || "").slice(0, 8)}…`,
)

// ---------- NEGATIVE PATHS first (fast; surface schema/validation bugs) ----------

await runCase("negative: unknown provider", async () => {
  try {
    await imageGenerate.execute({
      runId: RUN_ID,
      id: "neg-unknown-provider",
      purpose: "unknown provider should fail fast",
      prompt: "anything",
      provider: "stable-diffusion-xl-not-supported",
    })
    throw new Error("expected an error but call succeeded")
  } catch (e) {
    const msg = (e as Error).message
    if (!/unknown provider/.test(msg)) throw new Error(`unexpected error: ${msg}`)
    return `correctly rejected: ${msg.slice(0, 120)}`
  }
})

await runCase("negative: gemini.image_edit rejects SVG reference", async () => {
  if (!(await fileExists(REF_SVG))) return `SKIPPED — ref svg missing at ${REF_SVG}`
  try {
    await imageEdit.execute({
      runId: RUN_ID,
      id: "neg-svg-ref",
      purpose: "SVG ref must be rejected for gemini",
      prompt: "edit me",
      referenceImagePaths: [REF_SVG],
      provider: "gemini-3-pro-image-preview",
    })
    throw new Error("expected an error but call succeeded")
  } catch (e) {
    const msg = (e as Error).message
    if (!/SVG/i.test(msg)) throw new Error(`unexpected error: ${msg}`)
    return `correctly rejected: ${msg.slice(0, 120)}`
  }
})

await runCase("negative: gemini.image_edit rejects maskPath", async () => {
  try {
    await imageEdit.execute({
      runId: RUN_ID,
      id: "neg-mask",
      purpose: "mask must be rejected for gemini",
      prompt: "edit me",
      referenceImagePaths: [REF_PNG],
      maskPath: REF_PNG,
      provider: "gemini-3-pro-image-preview",
    })
    throw new Error("expected an error but call succeeded")
  } catch (e) {
    const msg = (e as Error).message
    if (!/mask is not supported/i.test(msg)) throw new Error(`unexpected error: ${msg}`)
    return `correctly rejected: ${msg.slice(0, 120)}`
  }
})

// ---------- POSITIVE PATHS (real network calls) ----------

await runCase("gemini.image_generate (text→image)", async () => {
  const json = (await imageGenerate.execute({
    runId: RUN_ID,
    id: "gemini-gen-1",
    purpose: "Gemini text→image validation",
    prompt:
      "A small red cube floating above a soft pastel-blue background. Studio lighting. Minimal, clean.",
    size: "1024x1024",
    count: 1,
    provider: "gemini-3-pro-image-preview",
  })) as string
  return assertImageOutput(json, "image_generate", "gemini-3-pro-image-preview")
})

await runCase("gemini.image_edit (image+text→image)", async () => {
  const json = (await imageEdit.execute({
    runId: RUN_ID,
    id: "gemini-edit-1",
    purpose: "Gemini multimodal edit validation",
    prompt:
      "Redesign this logo in a futuristic neon cyberpunk style while preserving its overall shape. Return a single edited image.",
    referenceImagePaths: [REF_PNG],
    size: "1024x1024",
    count: 1,
    provider: "gemini-3-pro-image-preview",
  })) as string
  return assertImageOutput(json, "image_edit", "gemini-3-pro-image-preview")
})

await runCase("gpt-image-2.image_generate (text→image)", async () => {
  const json = (await imageGenerate.execute({
    runId: RUN_ID,
    id: "gpt-gen-1",
    purpose: "gpt-image-2 text→image validation",
    prompt:
      "A small red cube floating above a soft pastel-blue background. Studio lighting. Minimal, clean.",
    size: "1024x1024",
    count: 1,
    provider: "gpt-image-2",
  })) as string
  return assertImageOutput(json, "image_generate", "gpt-image-2")
})

await runCase("gpt-image-2.image_edit (image+text→image)", async () => {
  const json = (await imageEdit.execute({
    runId: RUN_ID,
    id: "gpt-edit-1",
    purpose: "gpt-image-2 multipart edit validation",
    prompt:
      "Redesign this logo in a futuristic neon cyberpunk style while preserving its overall shape. Return a single edited image.",
    referenceImagePaths: [REF_PNG],
    size: "1024x1024",
    count: 1,
    provider: "gpt-image-2",
  })) as string
  return assertImageOutput(json, "image_edit", "gpt-image-2")
})

// ---------- SUMMARY ----------

console.log("\n================ SUMMARY ================")
let allOk = true
for (const r of results) {
  const tag = r.ok ? "PASS" : "FAIL"
  console.log(`  ${tag.padEnd(4)}  ${(r.ms / 1000).toFixed(1).padStart(5)}s  ${r.name}`)
  if (!r.ok) allOk = false
}
console.log("=========================================")
if (!allOk) {
  console.error("\n[validate] some cases failed.")
  process.exit(1)
}
console.log("\n[validate] all cases passed.")
