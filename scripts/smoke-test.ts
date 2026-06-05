/**
 * scripts/smoke-test.ts — End-to-end smoke test for the harness tools without OpenCode.
 *
 * Validates the PNG-set + gallery shape:
 *  1. run_init scaffolds the run directory.
 *  2. design_bus post + read round-trip works.
 *  3. A fake research asset (placeholder PNG) is dropped into research/assets/ +
 *     a matching manifest entry recorded.
 *  4. image_edit (mock backend) writes a real PNG with sidecar JSON referencing
 *     the research asset.
 *  5. image_generate (mock backend) writes the remaining PNGs (≥ 10 total).
 *  6. 00-gallery.html embeds every required PNG with the broad regex.
 *  7. artifact_lint correctly catches a missing required deliverable, then passes
 *     a clean run.
 *  8. export_package assembles outputs/_tests/smoke/runs/<runId>/final/ with
 *     the PNG set + asset library + gallery.
 *
 * Run:
 *   DESIGN_IMAGE_BACKEND=mock npx tsx scripts/smoke-test.ts
 */

import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

process.env.DESIGN_IMAGE_BACKEND = process.env.DESIGN_IMAGE_BACKEND ?? "mock"
process.env.DESIGN_HARNESS_ROOT = process.env.DESIGN_HARNESS_ROOT ?? ".design-harness"
// Smoke-test artifacts live under outputs/_tests/smoke so they never collide
// with — or visually clutter — real production runs under outputs/runs/.
process.env.DESIGN_OUTPUTS_ROOT = process.env.DESIGN_OUTPUTS_ROOT ?? "outputs/_tests/smoke"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)

const TOOL_DIR = path.join(ROOT, ".opencode", "tools")

// Each tool default-exports or named-exports a { description, args, execute } object.
type Tool = {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx?: unknown): Promise<unknown>
}

async function loadDefault(file: string): Promise<Tool> {
  const mod = (await import(path.join(TOOL_DIR, file))) as { default: Tool }
  if (!mod.default) throw new Error(`${file} has no default export`)
  return mod.default
}

async function loadNamed(file: string, name: string): Promise<Tool> {
  const mod = (await import(path.join(TOOL_DIR, file))) as Record<string, Tool>
  if (!mod[name]) throw new Error(`${file} has no named export "${name}"`)
  return mod[name]
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`assert failed: ${msg}`)
}

async function readJson<T>(p: string): Promise<T> {
  const raw = await fs.readFile(p, "utf8")
  return JSON.parse(raw) as T
}

// Same 1×1 PNG used by the image_generate / image_edit mock backends.
const PLACEHOLDER_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="

async function main(): Promise<void> {
  console.log(`[smoke] cwd=${process.cwd()}`)
  console.log(`[smoke] DESIGN_IMAGE_BACKEND=${process.env.DESIGN_IMAGE_BACKEND}`)

  const runInit = await loadDefault("run_init.ts")
  const busPost = await loadNamed("design_bus.ts", "post")
  const busRead = await loadNamed("design_bus.ts", "read")
  const imageGenerate = await loadDefault("image_generate.ts")
  const imageEdit = await loadDefault("image_edit.ts")
  const artifactLint = await loadDefault("artifact_lint.ts")
  const exportPackage = await loadDefault("export_package.ts")

  // -- 1. run_init ------------------------------------------------------------
  const runIdHint = `smoke-${Date.now()}`
  const runInitOut = JSON.parse(
    (await runInit.execute({
      brief: "smoke test brief",
      resolvedScope: JSON.stringify({
        mode: "extension",
        language: "zh+en",
        design_system_preference: "let_system_choose",
        brand_positioning: {
          identity_essence: "let-the-system-choose",
          feelings_to_evoke: ["knowledge", "public-trust"],
          trust_anchors: "let-research-infer",
        },
      }),
      runIdOverride: runIdHint,
    })) as string,
  ) as { runId: string; runDir: string; outputDir: string; paths: Record<string, string> }
  console.log(`[smoke] runId=${runInitOut.runId}`)
  assert(runInitOut.runId === runIdHint, "runId mismatch")
  assert(
    await fs.stat(runInitOut.runDir).then(() => true),
    "runDir not created",
  )
  for (const sub of [
    "research",
    "research/assets",
    "plan",
    "artifacts",
    "artifacts/generated-images",
    "artifacts/edits",
    "review",
  ]) {
    assert(
      await fs
        .stat(path.join(runInitOut.runDir, sub))
        .then(() => true)
        .catch(() => false),
      `subdir ${sub} missing`,
    )
  }
  // run_init must surface the new paths so subagents can resolve them.
  assert(
    typeof runInitOut.paths.researchAssetsDir === "string" &&
      runInitOut.paths.researchAssetsDir.endsWith("research/assets"),
    "run_init.paths.researchAssetsDir missing or wrong",
  )
  assert(
    typeof runInitOut.paths.editsDir === "string" &&
      runInitOut.paths.editsDir.endsWith("artifacts/edits"),
    "run_init.paths.editsDir missing or wrong",
  )

  const runId = runInitOut.runId
  const runDir = runInitOut.runDir
  const artifactsDir = runInitOut.paths.artifactsDir
  const planDir = runInitOut.paths.planDir
  const reviewDir = runInitOut.paths.reviewDir

  // -- 2. bus post + read -----------------------------------------------------
  const postOut = JSON.parse(
    (await busPost.execute({
      runId,
      from: "design-primary",
      to: "design-research",
      type: "kickoff",
      phase: "RESEARCH",
      summary: "Begin research phase",
      severity: "low",
      round: 1,
      artifactRefs: ["brief.json"],
      requestedAction: "Produce evidence.json",
    })) as string,
  ) as { ok: boolean; messageId: string; warnings: string[] }
  assert(postOut.ok, "post failed")
  assert(postOut.messageId.length > 0, "no messageId")
  assert(postOut.warnings.length === 0, `unexpected warnings: ${postOut.warnings.join("; ")}`)

  // Negative: invalid sender (`all`) must throw
  let threwOnAll = false
  try {
    await busPost.execute({
      runId,
      from: "all",
      to: "design-research",
      type: "kickoff",
      summary: "should fail",
    })
  } catch {
    threwOnAll = true
  }
  assert(threwOnAll, "bus.post must reject from='all'")

  // Negative: invalid type warns but does not throw
  const warnOut = JSON.parse(
    (await busPost.execute({
      runId,
      from: "design-primary",
      to: "design-research",
      type: "totally-made-up",
      summary: "should warn but succeed",
    })) as string,
  ) as { ok: boolean; warnings: string[] }
  assert(warnOut.ok, "post warn failed")
  assert(warnOut.warnings.length > 0, "expected canonical-type warning")

  const readOut = JSON.parse(
    (await busRead.execute({
      runId,
      agent: "design-research",
    })) as string,
  ) as { count: number; messages: Array<{ from: string; to: string; type: string }> }
  assert(readOut.count >= 2, `expected at least 2 messages for research, got ${readOut.count}`)
  assert(
    readOut.messages.every((m) => m.to === "design-research" || m.to === "all"),
    "bus.read returned messages addressed to other agents",
  )

  // -- 3. Drop a fake research asset (placeholder PNG) + manifest -------------
  // Simulates what `research_asset_fetch` would have produced for the official logo.
  const assetsDir = path.join(runDir, "research", "assets")
  await fs.mkdir(assetsDir, { recursive: true })
  const officialLogoPath = path.join(assetsDir, "official-logo.png")
  const placeholderPng = Buffer.from(PLACEHOLDER_PNG_BASE64, "base64")
  await fs.writeFile(officialLogoPath, placeholderPng)
  const officialLogoEntry = {
    id: "official-logo",
    file: "official-logo.png",
    source_url: "https://example.org/official-logo.png",
    kind: "logo",
    do_not_replace: true,
    allowed_for_edit: true,
    license_note: "smoke-test placeholder",
    description: "Smoke-test fake official logo",
    retrieved_at: new Date().toISOString(),
    sha256: "smoke-sha",
    bytes: placeholderPng.length,
    mime: "image/png",
  }
  const campusEntry = {
    id: "campus-1",
    file: "campus-1.png",
    source_url: "https://example.org/campus-1.png",
    kind: "campus",
    do_not_replace: false,
    allowed_for_edit: true,
    license_note: "smoke-test placeholder",
    description: "Smoke-test campus photo",
    retrieved_at: new Date().toISOString(),
    sha256: "smoke-sha-2",
    bytes: placeholderPng.length,
    mime: "image/png",
  }
  await fs.writeFile(path.join(assetsDir, "campus-1.png"), placeholderPng)
  await fs.writeFile(
    path.join(assetsDir, "manifest.json"),
    JSON.stringify(
      { runId, assets: [officialLogoEntry, campusEntry], updated_at: new Date().toISOString() },
      null,
      2,
    ),
    "utf8",
  )

  // -- 4. image_edit (mock) ---------------------------------------------------
  // Compose the protected logo onto a poster background. Mock backend writes a
  // 1×1 PNG identical to the placeholder, but the sidecar must record the
  // reference path so Critic can verify reference_grounding later.
  const editOut = JSON.parse(
    (await imageEdit.execute({
      runId,
      id: "01-logo-application-poster",
      purpose: "Smoke: logo-on-poster via image_edit",
      prompt: "Place the reference logo at top-left on an ivory paper background.",
      referenceImagePaths: ["research/assets/official-logo.png"],
      size: "1024x1024",
      count: 1,
    })) as string,
  ) as {
    ok: boolean
    backend: string
    items: Array<{
      file: string
      relativePath: string
      mime: string
      size: string
      references: Array<{ path: string; sha256: string }>
    }>
  }
  assert(editOut.ok, "image_edit failed")
  assert(editOut.backend === "mock", `expected mock backend, got ${editOut.backend}`)
  const edit = editOut.items[0]
  assert(edit.file.endsWith(".png"), "image_edit must write .png")
  assert(
    edit.relativePath === "edits/01-logo-application-poster.png",
    `wrong relativePath: ${edit.relativePath}`,
  )
  assert(edit.references.length === 1, "edit sidecar must record the reference")
  assert(
    edit.references[0].path.includes("official-logo.png"),
    "edit reference must point at official-logo.png",
  )
  // Sidecar must exist on disk
  const editSidecarRaw = await fs.readFile(`${edit.file}.json`, "utf8")
  const editSidecar = JSON.parse(editSidecarRaw) as {
    tool: string
    references: Array<{ path: string }>
  }
  assert(editSidecar.tool === "image_edit", "sidecar must record tool=image_edit")
  assert(editSidecar.references.length === 1, "sidecar references missing")

  // -- 4b. Negative: sub-1024 sizes must be rejected (live backend min). -----
  let threwOnSmallSize = false
  try {
    await imageGenerate.execute({
      runId,
      id: "neg-tiny-size",
      purpose: "Smoke negative: backend min size",
      prompt: "should fail",
      size: "512x512",
      count: 1,
    })
  } catch (e) {
    threwOnSmallSize = /invalid size/i.test((e as Error).message)
  }
  assert(threwOnSmallSize, "image_generate must reject sizes below 1024×1024 (backend minimum)")

  let threwOnSmallEdit = false
  try {
    await imageEdit.execute({
      runId,
      id: "neg-tiny-edit",
      purpose: "Smoke negative: backend min size",
      prompt: "should fail",
      referenceImagePaths: ["research/assets/official-logo.png"],
      size: "256x256",
      count: 1,
    })
  } catch (e) {
    threwOnSmallEdit = /invalid size/i.test((e as Error).message)
  }
  assert(threwOnSmallEdit, "image_edit must reject sizes below 1024×1024 (backend minimum)")

  // -- 4c. Negative: image_edit must require at least one reference path. ----
  let threwOnNoRefs = false
  try {
    await imageEdit.execute({
      runId,
      id: "neg-no-refs",
      purpose: "Smoke negative: no references",
      prompt: "should fail",
      referenceImagePaths: [],
      size: "1024x1024",
      count: 1,
    })
  } catch (e) {
    threwOnNoRefs = /at least one path/i.test((e as Error).message)
  }
  assert(threwOnNoRefs, "image_edit must reject empty referenceImagePaths")

  // -- 5. image_generate (mock) ×9 to satisfy the ≥ 10 PNG floor --------------
  // We already have 1 edited PNG; generate 9 more to reach 10.
  const generateIds = [
    "02-campaign-poster-zh",
    "03-campaign-poster-en",
    "04-social-card-announce",
    "05-social-card-portrait",
    "06-social-card-call",
    "07-merch-mockup",
    "08-signage-mockup",
    "09-moodboard",
    "10-application-on-campus",
  ]
  for (const id of generateIds) {
    const out = JSON.parse(
      (await imageGenerate.execute({
        runId,
        id,
        purpose: `Smoke generated PNG ${id}`,
        prompt: `Editorial mock for ${id}`,
        size: "1024x1024",
        count: 1,
      })) as string,
    ) as { ok: boolean; items: Array<{ relativePath: string; file: string }> }
    assert(out.ok, `image_generate failed for ${id}`)
    assert(
      out.items[0].relativePath === `generated-images/${id}.png`,
      `wrong relativePath for ${id}: ${out.items[0].relativePath}`,
    )
    // Every generated PNG must carry a sidecar with tool=image_generate so
    // Critic + artifact_lint can distinguish generation from edit and score
    // reference_grounding accordingly.
    const genSidecarRaw = await fs.readFile(`${out.items[0].file}.json`, "utf8")
    const genSidecar = JSON.parse(genSidecarRaw) as {
      tool?: string
      references?: unknown[]
    }
    assert(
      genSidecar.tool === "image_generate",
      `${id} sidecar must record tool=image_generate, got ${genSidecar.tool}`,
    )
    assert(
      Array.isArray(genSidecar.references) && genSidecar.references.length === 0,
      `${id} sidecar must record references=[] (no references for text-to-image)`,
    )
  }

  // -- 5.5 Write a minimal plan/design_system.json so artifact_lint can run --
  // The new lint requires the must-use design contract. Smoke uses a tiny,
  // schema-valid system; the SII reference under
  // .opencode/skills/design-system/reference/sii.design_system.json is the
  // canonical full-fat example.
  const smokeSystem = {
    schema_version: "1.0.0",
    runId,
    mode: "extension",
    palette: {
      tokens: [
        { name: "brand-blue", hex: "#0168b7", role: "primary",   notes: "primary anchor" },
        { name: "ink",        hex: "#0a1a2f", role: "text",      notes: "primary text" },
        { name: "paper",      hex: "#f7f8fa", role: "surface",   notes: "primary surface" },
        { name: "cool-grey",  hex: "#6b7785", role: "secondary", notes: "captions, dividers" },
      ],
      contrast_rules: ["text on paper meets AAA"],
      do_not: ["no second blue"],
    },
    typography: {
      stack_cjk:   ["Source Han Sans CN", "PingFang SC", "system-ui", "sans-serif"],
      stack_latin: ["Montserrat", "Inter", "system-ui", "sans-serif"],
      stack_mono:  ["JetBrains Mono", "ui-monospace", "monospace"],
      roles: {
        display:  { family: "Source Han Sans CN Bold", weight: "700", size_px_at_1024x1792: "112-140", use: "poster hero" },
        headline: { family: "Source Han Sans CN Medium", weight: "600", size_px_at_1024x1792: "56-80", use: "section" },
        body:     { family: "Source Han Sans CN Regular", weight: "400", size_px_at_1024x1792: "20-24", use: "supporting" },
      },
      cjk_punctuation: "Full-width comma 「，」 and period 「。」",
      lockup_rule:     "CJK on top, Latin under-line, never reversed.",
    },
    grid: {
      poster_1024x1792: { columns: 6, outer_margin_px: [80, 80, 96, 64], gutter_px: 24 },
    },
    motif_system: {
      name: "Smoke Test Grid",
      description: "Ambient blueprint grid; no glow, no neural-net motif.",
      do: ["Use as ambient structure."],
      do_not: ["Do not draw glowing brains."],
    },
    imagery_strategy: {
      approach: "Composed type + protected mark.",
      photo_treatment: "Cool blue-grey grade.",
      no_stock_cliches: ["No glowing brains."],
    },
    voice: {
      register: "academic",
      principle_keywords: ["smoke"],
      do_say: ["smoke test claim a", "smoke test claim b"],
      do_not_say: ["leveraging synergies", "next-generation paradigm"],
    },
    lockup: {
      string_zh: "测试品牌",
      string_en: "Smoke Test Brand",
      clear_space_px: 32,
      placement_rules: ["Top-left of posters."],
    },
    asset_usage_policy: {
      do_not_replace_asset_ids: ["official-logo"],
      preferred_tool: "image_edit",
      image_generate_use_when: "abstract texture only",
    },
    do_not_use: ["AI brain", "neural net glow", "Lorem ipsum"],
  }
  await fs.writeFile(
    path.join(planDir, "design_system.json"),
    JSON.stringify(smokeSystem, null, 2),
    "utf8",
  )

  // -- 6. Write the plan deliverable manifest (≥ 10 PNGs + gallery) ----------
  const deliverables = [
    {
      id: "01-logo-application-poster",
      file: "artifacts/edits/01-logo-application-poster.png",
      kind: "png",
      purpose: "Logo-on-poster (edited from official logo)",
      acceptance_test: "Logo preserved; ivory background.",
      required: true,
      method: "image_edit",
      reference_asset_ids: ["official-logo"],
      required_tokens: ["brand-blue", "ink", "paper"],
      required_roles:  ["display", "body"],
    },
    ...generateIds.map((id) => ({
      id,
      file: `artifacts/generated-images/${id}.png`,
      kind: "png",
      purpose: `PNG deliverable ${id}`,
      acceptance_test: "exists & embedded in gallery",
      required: true,
      method: "image_generate",
      required_tokens: ["brand-blue", "ink", "paper"],
      required_roles:  ["display", "body"],
    })),
    {
      id: "00-gallery",
      file: "artifacts/00-gallery.html",
      kind: "html",
      purpose: "Self-contained gallery wrapping every PNG",
      acceptance_test: "Embeds every required PNG.",
      required: true,
      method: "manual",
    },
  ]
  await fs.writeFile(
    path.join(planDir, "deliverable_manifest.json"),
    JSON.stringify({
      runId,
      min_items: deliverables.length,
      design_system_ref: "plan/design_system.json",
      deliverables,
    }, null, 2),
    "utf8",
  )

  // -- 7. artifact_lint must FAIL before the gallery exists ------------------
  const lintBad = JSON.parse(
    (await artifactLint.execute({ runId })) as string,
  ) as { ok: boolean; errors: Array<{ rule: string }> }
  assert(!lintBad.ok, "lint should fail when gallery is missing")
  assert(
    lintBad.errors.some(
      (e) => e.rule === "gallery.missing" || e.rule === "artifact.manifest.missing",
    ),
    `expected gallery.missing or artifact.manifest.missing error, got ${JSON.stringify(
      lintBad.errors.map((e) => e.rule),
    )}`,
  )

  // -- 8. Write 00-gallery.html + artifact-manifest.json ----------------------
  const galleryThumbs = deliverables
    .filter((d) => d.kind === "png")
    .map(
      (d) => `<figure>
  <img src="${d.file.replace(/^artifacts\//, "")}" alt="${d.id}">
  <figcaption><strong>${d.id}</strong><br>${d.purpose}</figcaption>
</figure>`,
    )
    .join("\n")
  const galleryHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Smoke Gallery · ${runId}</title>
  <style>
    body { font-family: -apple-system, "PingFang SC", system-ui, sans-serif; margin: 40px; }
    h1 { font-size: 24px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 16px; }
    figure { margin: 0; border: 1px solid #eee; padding: 8px; }
    img { width: 100%; height: 180px; object-fit: cover; background: #f5f5f5; }
    figcaption { font-size: 12px; padding: 8px 0; }
  </style>
</head>
<body>
  <h1>Smoke gallery</h1>
  <p>Brief: smoke test brief</p>
  <div class="grid">
    ${galleryThumbs}
  </div>
</body>
</html>
`
  await fs.writeFile(path.join(artifactsDir, "00-gallery.html"), galleryHtml, "utf8")

  const artifactManifest = {
    runId,
    generated_at: new Date().toISOString(),
    items: [
      {
        id: "00-gallery",
        path: "artifacts/00-gallery.html",
        kind: "html",
        purpose: "Self-contained gallery",
        size_bytes: 0,
        references: deliverables
          .filter((d) => d.kind === "png")
          .map((d) => d.file),
        method: "manual",
      },
      ...deliverables
        .filter((d) => d.kind === "png")
        .map((d) => ({
          id: d.id,
          path: d.file,
          kind: "png",
          purpose: d.purpose,
          size_bytes: 0,
          method: (d as { method?: string }).method ?? "image_generate",
          references:
            (d as { reference_asset_ids?: string[] }).reference_asset_ids?.map(
              (rid) => `research/assets/${rid}.png`,
            ) ?? [],
        })),
    ],
    summary: "Smoke run: PNG image set + gallery",
  }
  await fs.writeFile(
    path.join(artifactsDir, "artifact-manifest.json"),
    JSON.stringify(artifactManifest, null, 2),
    "utf8",
  )

  // -- 9. artifact_lint must PASS now -----------------------------------------
  const lintGood = JSON.parse(
    (await artifactLint.execute({ runId })) as string,
  ) as {
    ok: boolean
    errors: Array<{ rule: string; detail: string }>
    warnings: Array<{ rule: string; detail: string }>
    stats?: {
      required_png_count: number
      grounded_png_count: number
      edited_png_count: number
      generated_png_count: number
      editable_asset_count: number
      protected_asset_count: number
      protected_assets_edited: number
    }
  }
  assert(
    lintGood.ok,
    `lint should pass; errors: ${JSON.stringify(lintGood.errors)}`,
  )
  assert(lintGood.stats, "lint should expose grounding stats")
  assert(
    lintGood.stats!.required_png_count === 10,
    `lint stats.required_png_count should be 10, got ${lintGood.stats!.required_png_count}`,
  )
  assert(
    lintGood.stats!.edited_png_count === 1,
    `lint stats.edited_png_count should be 1, got ${lintGood.stats!.edited_png_count}`,
  )
  assert(
    lintGood.stats!.generated_png_count === 9,
    `lint stats.generated_png_count should be 9, got ${lintGood.stats!.generated_png_count}`,
  )
  assert(
    lintGood.stats!.grounded_png_count === 1,
    `lint stats.grounded_png_count should be 1, got ${lintGood.stats!.grounded_png_count}`,
  )
  assert(
    lintGood.stats!.protected_asset_count === 1 && lintGood.stats!.protected_assets_edited === 1,
    `lint should record 1 protected asset used by image_edit; got protected=${lintGood.stats!.protected_asset_count}, edited=${lintGood.stats!.protected_assets_edited}`,
  )
  // We expect at least the weak_grounding warning (only 1 of 10 grounded).
  assert(
    lintGood.warnings.some((w) => w.rule === "reference.weak_grounding"),
    `expected weak_grounding warning, got: ${JSON.stringify(lintGood.warnings.map((w) => w.rule))}`,
  )

  // -- 10. Add a critique + export_package ------------------------------------
  const critique = {
    runId,
    round: 1,
    verdict: "pass",
    hard_fail: false,
    scores: {
      requirement_coverage: 4,
      non_duplication: 5,
      reference_grounding: 4,
      visual_quality: 4,
      deliverability: 5,
    },
    patch_list: [],
    next_action: "accept",
  }
  await fs.writeFile(
    path.join(reviewDir, "critique_round_1.json"),
    JSON.stringify(critique, null, 2),
    "utf8",
  )
  await fs.writeFile(
    path.join(reviewDir, "critique_round_1.md"),
    `# Critique · Round 1\n\nverdict: pass\n`,
    "utf8",
  )

  const pkgOut = JSON.parse(
    (await exportPackage.execute({ runId })) as string,
  ) as {
    ok: boolean
    finalDir: string
    indexHtml: string
    manifest: string
    item_count: number
    png_count: number
    asset_count: number
    grounded_count: number
    edited_count: number
    generated_count: number
    gallery_href: string | null
    verdict: string
    latest_round: number
  }
  assert(pkgOut.ok, "export_package failed")
  assert(pkgOut.verdict === "pass", `unexpected verdict ${pkgOut.verdict}`)
  assert(pkgOut.latest_round === 1, `latest_round should be 1, got ${pkgOut.latest_round}`)
  assert(
    pkgOut.png_count === 10,
    `expected 10 PNG deliverables in package, got ${pkgOut.png_count}`,
  )
  assert(
    pkgOut.asset_count === 2,
    `expected 2 research assets carried into package, got ${pkgOut.asset_count}`,
  )
  assert(
    pkgOut.gallery_href === "artifacts/00-gallery.html",
    `gallery_href should point at 00-gallery.html, got ${pkgOut.gallery_href}`,
  )
  assert(
    pkgOut.edited_count === 1,
    `expected 1 image_edit-produced PNG, got ${pkgOut.edited_count}`,
  )
  assert(
    pkgOut.generated_count === 9,
    `expected 9 image_generate-produced PNGs, got ${pkgOut.generated_count}`,
  )
  assert(
    pkgOut.grounded_count === 1,
    `expected 1 grounded PNG (the edit), got ${pkgOut.grounded_count}`,
  )

  const indexBuf = await fs.readFile(pkgOut.indexHtml, "utf8")
  assert(indexBuf.includes("AI Design Harness"), "index.html missing title")
  assert(
    indexBuf.includes("artifacts/00-gallery.html"),
    "index.html missing gallery link",
  )
  assert(
    indexBuf.includes("research/assets/official-logo.png"),
    "index.html missing official-logo asset sidebar entry",
  )
  // Verify the headline thumb-grid embeds at least one PNG inline.
  assert(
    indexBuf.includes("artifacts/edits/01-logo-application-poster.png") ||
      indexBuf.includes("artifacts/generated-images/02-campaign-poster-zh.png"),
    "index.html should embed at least one PNG thumbnail",
  )

  const pkgManifest = await readJson<{
    items: unknown[]
    png_count: number
    asset_count: number
    grounded_count: number
    edited_count: number
    generated_count: number
  }>(pkgOut.manifest)
  assert(pkgManifest.items.length === pkgOut.item_count, "manifest item_count mismatch")
  assert(pkgManifest.png_count === 10, "manifest png_count mismatch")
  assert(pkgManifest.grounded_count === 1, "manifest grounded_count mismatch")
  assert(pkgManifest.edited_count === 1, "manifest edited_count mismatch")
  assert(pkgManifest.generated_count === 9, "manifest generated_count mismatch")

  // 11-technical-notes.md must surface the grounding section so reviewers can
  // see edited/generated/grounded counts without re-reading every sidecar.
  const techNotesPath = path.join(pkgOut.finalDir, "11-technical-notes.md")
  const techNotesRaw = await fs.readFile(techNotesPath, "utf8")
  assert(
    /## Reference grounding/.test(techNotesRaw),
    "11-technical-notes.md missing '## Reference grounding' section",
  )
  assert(
    /Produced via image_edit: 1/.test(techNotesRaw),
    "11-technical-notes.md grounding line incorrect (expected '1' for image_edit)",
  )

  const paths = (pkgManifest.items as Array<{ path: string }>).map((i) => i.path)
  assert(
    paths.some((p) => p.endsWith("00-index.html")),
    "package-manifest missing 00-index.html entry",
  )
  assert(
    paths.some((p) => p.endsWith("11-technical-notes.md")),
    "package-manifest missing 11-technical-notes.md entry",
  )
  assert(
    paths.some((p) => p.endsWith("research/assets/official-logo.png")),
    "package-manifest missing the research asset binary",
  )
  assert(
    paths.some((p) => p.endsWith("artifacts/00-gallery.html")),
    "package-manifest missing artifacts/00-gallery.html",
  )
  assert(
    paths.some((p) => p.includes("artifacts/edits/01-logo-application-poster.png")),
    "package-manifest missing the edited PNG",
  )

  console.log("[smoke] ALL CHECKS PASSED ✓")
  console.log(`[smoke] inspect: ${pkgOut.indexHtml}`)
}

main().catch((err: unknown) => {
  console.error("[smoke] FAILED:", err instanceof Error ? err.stack ?? err.message : err)
  process.exit(1)
})
