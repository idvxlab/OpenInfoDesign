#!/usr/bin/env tsx
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

type PromptSpec = {
  id: string
  title: string
  size: string
  purpose: string
  prompt: string
  negativePrompt: string
}

type Tool = {
  execute(args: Record<string, unknown>, ctx?: unknown): Promise<unknown>
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, "..")
process.chdir(root)

async function loadDotEnv(): Promise<void> {
  try {
    const raw = await fs.readFile(path.join(root, ".env"), "utf8")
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
    // .env is optional when values are already exported.
  }
}

function sniff(buf: Buffer): "png" | "jpeg" | "webp" | "gif" | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png"
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg"
  if (
    buf.length >= 12 &&
    buf.slice(0, 4).toString("ascii") === "RIFF" &&
    buf.slice(8, 12).toString("ascii") === "WEBP"
  ) return "webp"
  if (buf.length >= 6 && buf.slice(0, 6).toString("ascii").startsWith("GIF8")) return "gif"
  return null
}

async function loadDefault(file: string): Promise<Tool> {
  const mod = (await import(path.join(root, ".opencode", "tools", file))) as { default: Tool }
  return mod.default
}

await loadDotEnv()
process.env.DESIGN_IMAGE_BACKEND = process.env.DESIGN_IMAGE_BACKEND ?? "codex"
process.env.DESIGN_IMAGE_PROVIDER = process.env.DESIGN_IMAGE_PROVIDER ?? "gpt-image-2"
process.env.DESIGN_HARNESS_ROOT = process.env.DESIGN_HARNESS_ROOT ?? ".design-harness"

const runInit = await loadDefault("run_init.ts")
const imageGenerate = await loadDefault("image_generate.ts")

const promptSpecs = JSON.parse(
  await fs.readFile(path.join(root, "docs", "tech-slide-image-prompts.json"), "utf8"),
) as PromptSpec[]

const init = JSON.parse(
  (await runInit.execute({
    brief: "Generate three 16:9 visual plates for the technical PPT about the AI Design Harness.",
    runIdOverride: `tech-slides-${new Date().toISOString().replace(/[:.]/g, "-")}`,
  })) as string,
) as { runId: string; runDir: string }

const outDir = path.join(root, "docs", "assets", "tech-slides")
await fs.mkdir(outDir, { recursive: true })

console.log(`[tech-slides] runId=${init.runId}`)
console.log(`[tech-slides] provider=${process.env.DESIGN_IMAGE_PROVIDER}`)
console.log(`[tech-slides] model=${process.env.DESIGN_IMAGE_MODEL || "(tool default)"}`)
console.log(`[tech-slides] output=${outDir}`)

for (let i = 0; i < promptSpecs.length; i++) {
  const spec = promptSpecs[i]
  console.log(`[tech-slides] generating ${i + 1}/${promptSpecs.length}: ${spec.title}`)
  const result = JSON.parse(
    (await imageGenerate.execute({
      runId: init.runId,
      id: spec.id,
      purpose: spec.purpose,
      prompt: spec.prompt,
      negativePrompt: spec.negativePrompt,
      size: spec.size,
      count: 1,
      provider: "gpt-image-2",
      quality: "high",
    })) as string,
  ) as { ok: boolean; items: Array<{ file: string }> }

  if (!result.ok || result.items.length !== 1) {
    throw new Error(`generation failed for ${spec.id}`)
  }

  const src = result.items[0].file
  const dest = path.join(outDir, `slide-${String(i + 1).padStart(2, "0")}.png`)
  const sidecarDest = `${dest}.json`
  await fs.copyFile(src, dest)
  await fs.copyFile(`${src}.json`, sidecarDest)

  const buf = await fs.readFile(dest)
  const kind = sniff(buf)
  if (!kind || buf.length < 1_000) {
    throw new Error(`invalid image output for ${spec.id}: kind=${kind} bytes=${buf.length}`)
  }
  console.log(`[tech-slides] saved ${dest} (${kind}, ${buf.length.toLocaleString()} bytes)`)
}

console.log("[tech-slides] done")
