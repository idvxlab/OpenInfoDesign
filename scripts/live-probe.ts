/**
 * scripts/live-probe.ts — Smoke-test the image_generate and image_edit tools
 * against the LIVE codex backend (whatever DESIGN_IMAGE_ENDPOINT /
 * DESIGN_IMAGE_EDIT_ENDPOINT in your .env point to — by default the OpenAI
 * public /v1/images/* endpoints).
 *
 * This is intentionally NOT part of `pnpm smoke` (which must stay deterministic
 * and offline). Run it manually when you want to confirm the tools work
 * end-to-end against the real gpt-image-2 endpoint:
 *
 *   DESIGN_IMAGE_BACKEND=codex npx tsx scripts/live-probe.ts
 *
 * It writes outputs into outputs/_tests/live-probe/runs/live-probe-<ts>/ so
 * they don't collide with — or clutter — real /design runs under outputs/runs/.
 */

import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

process.env.DESIGN_IMAGE_BACKEND = process.env.DESIGN_IMAGE_BACKEND ?? "codex"
process.env.DESIGN_HARNESS_ROOT = process.env.DESIGN_HARNESS_ROOT ?? ".design-harness"
process.env.DESIGN_OUTPUTS_ROOT = process.env.DESIGN_OUTPUTS_ROOT ?? "outputs/_tests/live-probe"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)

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

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`live-probe assert failed: ${msg}`)
}

// Magic header for a PNG file. The mock backend produces 1×1 PNGs (~70 bytes);
// real backend output is always > 1 KB. We use both signals to distinguish.
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

async function main(): Promise<void> {
  console.log(`[live-probe] cwd=${process.cwd()}`)
  console.log(`[live-probe] DESIGN_IMAGE_BACKEND=${process.env.DESIGN_IMAGE_BACKEND}`)

  const runInit = await loadDefault("run_init.ts")
  const imageGenerate = await loadDefault("image_generate.ts")
  const imageEdit = await loadDefault("image_edit.ts")

  const runIdHint = `live-probe-${Date.now()}`
  const init = JSON.parse(
    (await runInit.execute({
      brief: "Live probe: minimal end-to-end PNG generation against codex backend.",
      runIdOverride: runIdHint,
    })) as string,
  ) as { runId: string; runDir: string }
  const { runId, runDir } = init
  console.log(`[live-probe] runId=${runId}`)

  // Drop the existing sii_logo.jpeg into research/assets/ so we have a real
  // reference image for image_edit to consume.
  const assetsDir = path.join(runDir, "research", "assets")
  await fs.mkdir(assetsDir, { recursive: true })
  const seedRef = path.join(ROOT, "sii_logo.jpeg")
  const refTarget = path.join(assetsDir, "official-logo.jpg")
  await fs.copyFile(seedRef, refTarget)
  console.log(`[live-probe] seeded reference at ${refTarget}`)

  // 1) image_generate — real backend should return ≥ 1 KB PNG.
  console.log(`[live-probe] image_generate(...)…`)
  const genOut = JSON.parse(
    (await imageGenerate.execute({
      runId,
      id: "01-probe-poster",
      purpose: "Live probe poster",
      prompt:
        "Calm editorial photograph of a single ivory-paper poster pinned to a warm grey wall, soft afternoon side light, shot on 35mm at f/2.0, no readable text, no logos, no AI motifs.",
      size: "1024x1024",
      count: 1,
    })) as string,
  ) as {
    ok: boolean
    backend: string
    items: Array<{ file: string; sha256: string }>
  }
  assert(genOut.ok, "image_generate returned ok=false")
  console.log(`[live-probe] backend=${genOut.backend}`)
  const genBuf = await fs.readFile(genOut.items[0].file)
  assert(genBuf.length > 1_000, `expected real PNG > 1 KB, got ${genBuf.length} bytes`)
  assert(
    genBuf.subarray(0, 8).equals(PNG_MAGIC),
    `expected PNG magic header at start of ${genOut.items[0].file}`,
  )
  console.log(
    `[live-probe] image_generate OK · ${genOut.items[0].file} (${genBuf.length.toLocaleString()} bytes)`,
  )

  // 2) image_edit — real backend should return ≥ 1 KB PNG and the sidecar
  // must list the reference path with a sha256.
  console.log(`[live-probe] image_edit(...) using research/assets/official-logo.jpg…`)
  const editOut = JSON.parse(
    (await imageEdit.execute({
      runId,
      id: "02-probe-logo-edit",
      purpose: "Live probe logo edit",
      prompt:
        "EDIT INSTRUCTION:\n" +
        "- Preserve from reference 1 (official-logo): keep the mark exactly as-is, do not redraw or recolor; place at top-left, 96px from the top edge.\n" +
        "- ADD: a calm ivory background (#f7f5f0) with a single thin 1px hairline at 720px from the top.\n" +
        "- COMPOSITION: 1024×1024 portrait crop with the logo in the upper-left third.\n" +
        "- PALETTE: ivory #f7f5f0, ink #0d1117.\n" +
        "- DO NOT: redraw the logo; produce fake Latin; add glowing nodes.",
      referenceImagePaths: ["research/assets/official-logo.jpg"],
      size: "1024x1024",
      count: 1,
    })) as string,
  ) as {
    ok: boolean
    backend: string
    items: Array<{
      file: string
      references: Array<{ path: string; sha256: string }>
    }>
  }
  assert(editOut.ok, "image_edit returned ok=false")
  const editBuf = await fs.readFile(editOut.items[0].file)
  assert(editBuf.length > 1_000, `expected real edited PNG > 1 KB, got ${editBuf.length} bytes`)
  assert(
    editBuf.subarray(0, 8).equals(PNG_MAGIC),
    `expected PNG magic header at start of ${editOut.items[0].file}`,
  )
  assert(editOut.items[0].references.length === 1, "edit sidecar missing reference")
  const sidecar = JSON.parse(
    await fs.readFile(`${editOut.items[0].file}.json`, "utf8"),
  ) as { tool: string; references: Array<{ path: string; sha256: string }> }
  assert(sidecar.tool === "image_edit", "sidecar.tool must be image_edit")
  assert(sidecar.references[0].sha256.length === 64, "sidecar must record reference sha256")
  console.log(
    `[live-probe] image_edit OK · ${editOut.items[0].file} (${editBuf.length.toLocaleString()} bytes)`,
  )

  console.log("[live-probe] ALL LIVE CHECKS PASSED ✓")
  console.log(`[live-probe] artifacts:`)
  console.log(`  ${genOut.items[0].file}`)
  console.log(`  ${editOut.items[0].file}`)
}

main().catch((err: unknown) => {
  console.error(
    "[live-probe] FAILED:",
    err instanceof Error ? err.stack ?? err.message : err,
  )
  process.exit(1)
})
