#!/usr/bin/env tsx
/**
 * validate_artifact_lint_design_system.ts
 *
 * Drives `artifact_lint` against a synthetic run that exercises the new
 * design-system checks:
 *   1. Missing `plan/design_system.json` → `plan.design_system.missing` error.
 *   2. Schema-invalid `design_system.json` → `plan.design_system.schema` error.
 *   3. `deliverable_manifest.required_tokens` cites an unknown token →
 *      `plan.manifest.unknown_token` error.
 *   4. Valid system + valid manifest + a sidecar whose prompt does NOT cite the
 *      required token → `sidecar.token_citation` warning + stats reflect drift.
 *   5. Fully-compliant fixture → no design-system errors; stats expose
 *      design_system_loaded=1, primary_token_coverage_pct, palette_drift_count,
 *      motif_usage_count.
 *
 * We invoke the lint tool's logic by importing the .ts source directly through
 * tsx. The tool module exports the `tool({...})` wrapper; we wrap a minimal
 * mock so we can call `execute({runId})` and read back the JSON string.
 */

import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, "..")
const TOOL_DIR = path.join(ROOT, ".opencode", "tools")

// Mirror the smoke-test loader: dynamic import via path.join so the TS
// checker doesn't see a `.ts` extension and we don't need an OpenCode host.
type Tool = {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx?: unknown): Promise<unknown>
}

async function loadTool(file: string): Promise<Tool> {
  const mod = (await import(path.join(TOOL_DIR, file))) as { default: Tool }
  if (!mod.default) throw new Error(`Tool ${file} has no default export`)
  return mod.default
}

const lint = await loadTool("artifact_lint.ts")
const RUNS_ROOT = path.resolve(".design-harness/runs")

async function makeRun(): Promise<{ runId: string; runDir: string }> {
  const runId = `dslint-${Date.now()}-${randomUUID().slice(0, 8)}`
  const runDir = path.join(RUNS_ROOT, runId)
  await fs.mkdir(path.join(runDir, "plan"), { recursive: true })
  await fs.mkdir(path.join(runDir, "artifacts", "generated-images"), { recursive: true })
  await fs.mkdir(path.join(runDir, "artifacts", "edits"), { recursive: true })
  await fs.mkdir(path.join(runDir, "research", "assets"), { recursive: true })
  return { runId, runDir }
}

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
)

function check(name: string, ok: boolean, detail?: string) {
  const mark = ok ? "ok" : "FAIL"
  const line = `[${mark}] ${name}${detail ? " — " + detail : ""}`
  if (!ok) {
    console.error(line)
    process.exitCode = 1
  } else {
    console.log(line)
  }
}

async function writePlanManifest(runDir: string, deliverables: unknown[], min = 10) {
  await fs.writeFile(
    path.join(runDir, "plan", "deliverable_manifest.json"),
    JSON.stringify({ runId: path.basename(runDir), min_items: min, deliverables }, null, 2),
  )
}

async function writeArtifactManifest(runDir: string, items: unknown[]) {
  await fs.writeFile(
    path.join(runDir, "artifacts", "artifact-manifest.json"),
    JSON.stringify({ runId: path.basename(runDir), items }, null, 2),
  )
}

async function writeReferenceSystem(runDir: string) {
  const ref = JSON.parse(
    await fs.readFile(".opencode/skills/design-system/reference/sii.design_system.json", "utf8"),
  )
  ref.runId = path.basename(runDir)
  await fs.writeFile(path.join(runDir, "plan", "design_system.json"), JSON.stringify(ref, null, 2))
  return ref
}

async function placePng(runDir: string, rel: string, prompt: string, refs: string[] = []) {
  const abs = path.join(runDir, "artifacts", rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, PNG_1x1)
  await fs.writeFile(
    `${abs}.json`,
    JSON.stringify(
      {
        tool: refs.length ? "image_edit" : "image_generate",
        id: path.basename(rel, ".png"),
        prompt,
        references: refs.map((p) => ({ path: p, sha256: "0".repeat(64) })),
      },
      null,
      2,
    ),
  )
}

async function placeGallery(runDir: string, pngRels: string[]) {
  const imgs = pngRels.map((rel) => `<img src="${rel}" alt="${rel}">`).join("\n")
  const html = `<!DOCTYPE html><html><head><title>g</title></head><body>${imgs}</body></html>`
  await fs.writeFile(path.join(runDir, "artifacts", "00-gallery.html"), html)
}

async function clean(runId: string) {
  await fs.rm(path.join(RUNS_ROOT, runId), { recursive: true, force: true })
}

// We need 10 PNGs to satisfy png.count.too_few. Build a uniform 10-PNG set.
function tenDeliverables() {
  return Array.from({ length: 10 }, (_, i) => {
    const id = `${String(i + 1).padStart(2, "0")}-test`
    return {
      id,
      file: `artifacts/generated-images/${id}.png`,
      kind: "png",
      required: true,
      method: "image_generate" as const,
      required_tokens: ["brand-blue", "deep-ink", "paper"],
      required_roles: ["display", "body"],
    }
  })
}

function tenItems() {
  return Array.from({ length: 10 }, (_, i) => {
    const id = `${String(i + 1).padStart(2, "0")}-test`
    return { id, path: `artifacts/generated-images/${id}.png`, kind: "png" }
  })
}

// =============== TEST 1: missing design_system.json ===================
{
  const { runId, runDir } = await makeRun()
  await writePlanManifest(runDir, tenDeliverables())
  await writeArtifactManifest(runDir, tenItems())
  for (let i = 0; i < 10; i++) {
    const id = `${String(i + 1).padStart(2, "0")}-test`
    await placePng(runDir, `generated-images/${id}.png`, "PALETTE: brand-blue #0168b7 / TYPE: display")
  }
  await placeGallery(runDir, tenItems().map((it) => it.path.replace(/^artifacts\//, "")))
  const json = (await lint.execute({ runId })) as string
  const r = JSON.parse(json)
  const has = r.errors.some((e: { rule: string }) => e.rule === "plan.design_system.missing")
  check("TEST 1: missing design_system.json → plan.design_system.missing", has)
  check("TEST 1: report.ok is false", r.ok === false)
  await clean(runId)
}

// =============== TEST 2: schema-invalid design_system.json ===========
{
  const { runId, runDir } = await makeRun()
  await fs.writeFile(
    path.join(runDir, "plan", "design_system.json"),
    JSON.stringify({ schema_version: "1.0.0", palette: { tokens: [] } }), // missing everything else
  )
  await writePlanManifest(runDir, tenDeliverables())
  await writeArtifactManifest(runDir, tenItems())
  for (let i = 0; i < 10; i++) {
    const id = `${String(i + 1).padStart(2, "0")}-test`
    await placePng(runDir, `generated-images/${id}.png`, "prompt")
  }
  await placeGallery(runDir, tenItems().map((it) => it.path.replace(/^artifacts\//, "")))
  const r = JSON.parse((await lint.execute({ runId })) as string)
  const has = r.errors.some((e: { rule: string }) => e.rule === "plan.design_system.schema")
  check("TEST 2: bad schema → plan.design_system.schema", has)
  await clean(runId)
}

// =============== TEST 3: unknown token in required_tokens ============
{
  const { runId, runDir } = await makeRun()
  await writeReferenceSystem(runDir)
  const ds = tenDeliverables().map((d, i) => i === 0 ? { ...d, required_tokens: ["bogus-token"] } : d)
  await writePlanManifest(runDir, ds)
  await writeArtifactManifest(runDir, tenItems())
  for (let i = 0; i < 10; i++) {
    const id = `${String(i + 1).padStart(2, "0")}-test`
    await placePng(runDir, `generated-images/${id}.png`, "PALETTE: brand-blue #0168b7 / TYPE: display body / MOTIF: Frontier Signal Grid")
  }
  await placeGallery(runDir, tenItems().map((it) => it.path.replace(/^artifacts\//, "")))
  const r = JSON.parse((await lint.execute({ runId })) as string)
  const has = r.errors.some(
    (e: { rule: string; detail: string }) =>
      e.rule === "plan.manifest.unknown_token" && e.detail.includes("bogus-token"),
  )
  check("TEST 3: unknown required_tokens → plan.manifest.unknown_token", has)
  await clean(runId)
}

// =============== TEST 4: sidecar prompt does not cite token =========
{
  const { runId, runDir } = await makeRun()
  await writeReferenceSystem(runDir)
  await writePlanManifest(runDir, tenDeliverables())
  await writeArtifactManifest(runDir, tenItems())
  for (let i = 0; i < 10; i++) {
    const id = `${String(i + 1).padStart(2, "0")}-test`
    // Deliberately omit any mention of brand-blue / #0168b7 from the prompt.
    await placePng(runDir, `generated-images/${id}.png`, "No palette tokens cited here.")
  }
  await placeGallery(runDir, tenItems().map((it) => it.path.replace(/^artifacts\//, "")))
  const r = JSON.parse((await lint.execute({ runId })) as string)
  const tokenWarn = r.warnings.some(
    (w: { rule: string; detail: string }) =>
      w.rule === "sidecar.token_citation" && w.detail.includes("brand-blue"),
  )
  check("TEST 4: missing token citation → sidecar.token_citation warning", tokenWarn)
  check("TEST 4: stats.primary_token_coverage_pct == 0",
    r.stats?.primary_token_coverage_pct === 0,
    `got ${r.stats?.primary_token_coverage_pct}`)
  check("TEST 4: stats.design_system_loaded == 1", r.stats?.design_system_loaded === 1)
  await clean(runId)
}

// =============== TEST 5: fully compliant ============================
{
  const { runId, runDir } = await makeRun()
  await writeReferenceSystem(runDir)
  await writePlanManifest(runDir, tenDeliverables())
  await writeArtifactManifest(runDir, tenItems())
  const compliantPrompt = `PALETTE: brand-blue #0168b7 / deep-ink #0a1a2f / paper #f7f8fa
TYPE: display: Source Han Sans CN Bold @ 112px; body: Source Han Sans CN Regular @ 20px
MOTIF: Frontier Signal Grid — ambient blueprint structure
LOCKUP: "上海创智学院 / Shanghai Innovation Institute"
ON-IMAGE TEXT (verbatim): headline (zh): "在创新之前，先理解人"
DO NOT: random gradients, AI brain motifs`
  for (let i = 0; i < 10; i++) {
    const id = `${String(i + 1).padStart(2, "0")}-test`
    await placePng(runDir, `generated-images/${id}.png`, compliantPrompt)
  }
  await placeGallery(runDir, tenItems().map((it) => it.path.replace(/^artifacts\//, "")))
  const r = JSON.parse((await lint.execute({ runId })) as string)
  const dsMissing = r.errors.some(
    (e: { rule: string }) =>
      e.rule.startsWith("plan.design_system.") || e.rule === "plan.manifest.unknown_token",
  )
  check("TEST 5: no design-system errors on compliant fixture", !dsMissing,
    dsMissing ? JSON.stringify(r.errors.filter((e: { rule: string }) => e.rule.startsWith("plan.design_system.") || e.rule === "plan.manifest.unknown_token"), null, 2) : "")
  check("TEST 5: stats.primary_token_coverage_pct == 1.0",
    r.stats?.primary_token_coverage_pct === 1,
    `got ${r.stats?.primary_token_coverage_pct}`)
  check("TEST 5: stats.palette_drift_count == 0",
    r.stats?.palette_drift_count === 0,
    `got ${r.stats?.palette_drift_count}; drifted hexes may include some not-in-tokens`)
  check("TEST 5: stats.motif_usage_count == 10",
    r.stats?.motif_usage_count === 10,
    `got ${r.stats?.motif_usage_count}`)
  check("TEST 5: stats.do_not_use_violation_count == 0",
    r.stats?.do_not_use_violation_count === 0,
    `got ${r.stats?.do_not_use_violation_count}`)
  await clean(runId)
}

// =============== TEST 6: do_not_use violation when used affirmatively ====
// A sidecar that affirmatively mentions an `AI brain` motif (not in a DO NOT
// clause) MUST be flagged. This guards the inverted-signal bug I just fixed.
{
  const { runId, runDir } = await makeRun()
  await writeReferenceSystem(runDir)
  await writePlanManifest(runDir, tenDeliverables())
  await writeArtifactManifest(runDir, tenItems())
  const offendingPrompt = `PALETTE: brand-blue #0168b7 / deep-ink #0a1a2f / paper #f7f8fa
TYPE: display body
MOTIF: Frontier Signal Grid
ADD: a glowing AI brain hovering above the wordmark, with neon highlights.
ON-IMAGE TEXT (verbatim): headline: "test"`
  for (let i = 0; i < 10; i++) {
    const id = `${String(i + 1).padStart(2, "0")}-test`
    await placePng(runDir, `generated-images/${id}.png`, offendingPrompt)
  }
  await placeGallery(runDir, tenItems().map((it) => it.path.replace(/^artifacts\//, "")))
  const r = JSON.parse((await lint.execute({ runId })) as string)
  check("TEST 6: affirmative 'AI brain' usage → do_not_use_violation_count == 10",
    r.stats?.do_not_use_violation_count === 10,
    `got ${r.stats?.do_not_use_violation_count}`)
  const violation = r.warnings.some(
    (w: { rule: string; detail: string }) =>
      w.rule === "sidecar.do_not_use" && w.detail.includes("AI brain"),
  )
  check("TEST 6: sidecar.do_not_use warning emitted", violation)
  await clean(runId)
}

if (process.exitCode) {
  console.error("\n✘ validate_artifact_lint_design_system failed")
  process.exit(process.exitCode)
} else {
  console.log("\n✔ validate_artifact_lint_design_system passed (all assertions held)")
}
