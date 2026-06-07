/**
 * export_package — Assembles the final deliverable set for a run.
 *
 * The headline deliverable is the PNG image set + a single self-contained
 * gallery HTML. We:
 *   1. Copy artifacts/ (the PNG set + gallery + manifests + edit sidecars).
 *      Prior-round PNGs auto-archived under artifacts/_revisions/ are copied
 *      along with the live set so reviewers can compare v1 vs. v2.
 *   2. Copy research/assets/ (the asset library)
 *   3. Copy research/, plan/, review/, bus.jsonl
 *   4. Render outputs/runs/<runId>/final/00-index.html with thumbnails inline,
 *      the brief + verdict at the top, the gallery as the primary entry
 *      point, and an "official reference assets" sidebar so reviewers can
 *      see what was preserved vs. extended.
 *   5. Write package-manifest.json (sha256 of every file) and
 *      11-technical-notes.md (concise grading report).
 *
 * Why copy and not symlink: the final folder is meant to be zipped, attached
 * to a PPT, or e-mailed. Symlinks break in transit.
 *
 * Output path: production runs land under outputs/runs/<runId>/final/. Test
 * scripts set DESIGN_OUTPUTS_ROOT=outputs/_tests/<category> so their
 * runs/<runId>/final/ ends up under outputs/_tests/<category>/ — keeping the
 * top of outputs/ clean for end users to find their actual runs.
 */

import { tool } from "@opencode-ai/plugin"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"


type ManifestItem = {
  path: string
  size_bytes: number
  sha256: string
  kind: string
  purpose?: string
}

type ResearchAsset = {
  id: string
  file: string
  source_url?: string
  kind?: string
  do_not_replace?: boolean
  allowed_for_edit?: boolean
  description?: string
}

async function copyTree(src: string, dst: string): Promise<ManifestItem[]> {
  const out: ManifestItem[] = []
  let stat: import("node:fs").Stats
  try {
    stat = await fs.stat(src)
  } catch {
    return out
  }
  if (stat.isFile()) {
    await fs.mkdir(path.dirname(dst), { recursive: true })
    await fs.copyFile(src, dst)
    const buf = await fs.readFile(dst)
    out.push({
      path: dst,
      size_bytes: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
      kind: path.extname(dst).slice(1) || "bin",
    })
    return out
  }
  const entries = await fs.readdir(src, { withFileTypes: true })
  for (const e of entries) {
    const s = path.join(src, e.name)
    const d = path.join(dst, e.name)
    if (e.isDirectory()) {
      out.push(...(await copyTree(s, d)))
    } else if (e.isFile()) {
      out.push(...(await copyTree(s, d)))
    }
  }
  return out
}

async function readMaybe(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf8")
  } catch {
    return null
  }
}

function critiqueRoundNumber(filename: string): number {
  const m = /^critique_round_(\d+)\.(?:json|md)$/.exec(filename)
  return m ? parseInt(m[1], 10) : -1
}

async function readLatestCritique(reviewDir: string): Promise<{
  jsonPath: string | null
  mdPath: string | null
  parsed: Record<string, unknown> | null
  round: number
}> {
  let entries: string[] = []
  try {
    entries = await fs.readdir(reviewDir)
  } catch {
    return { jsonPath: null, mdPath: null, parsed: null, round: -1 }
  }
  const byRound = entries
    .map((name) => ({ name, round: critiqueRoundNumber(name) }))
    .filter((x) => x.round >= 0)
    .sort((a, b) => b.round - a.round)
  const topRound = byRound.length ? byRound[0].round : -1
  const jsonName = byRound.find((x) => x.round === topRound && x.name.endsWith(".json"))?.name
  const mdName = byRound.find((x) => x.round === topRound && x.name.endsWith(".md"))?.name
  const jsonPath = jsonName ? path.join(reviewDir, jsonName) : null
  const mdPath = mdName ? path.join(reviewDir, mdName) : null
  let parsed: Record<string, unknown> | null = null
  if (jsonPath) {
    const raw = await readMaybe(jsonPath)
    if (raw) {
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = null
      }
    }
  }
  return { jsonPath, mdPath, parsed, round: topRound }
}

async function rmrf(p: string): Promise<void> {
  try {
    await fs.rm(p, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

async function readResearchAssets(runDir: string): Promise<ResearchAsset[]> {
  const raw = await readMaybe(
    path.join(runDir, "research", "assets", "manifest.json"),
  )
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as { assets?: ResearchAsset[] }
    return parsed.assets ?? []
  } catch {
    return []
  }
}

type PlanDeliverable = {
  id: string
  file: string
  kind?: string
  required?: boolean
  purpose?: string
  reference?: string
  method?: string
  reference_asset_ids?: string[]
}

async function readPlanDeliverables(runDir: string): Promise<PlanDeliverable[]> {
  const raw = await readMaybe(path.join(runDir, "plan", "deliverable_manifest.json"))
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as { deliverables?: PlanDeliverable[] }
    return parsed.deliverables ?? []
  } catch {
    return []
  }
}

type GroundingStats = {
  required_png_count: number
  grounded_png_count: number
  edited_png_count: number
  generated_png_count: number
}

/**
 * Walk the required-PNG sidecars in the (already-copied) final/artifacts/ dir
 * and compute reference-grounding stats. These are recorded in the manifest +
 * tech notes so the operator can audit the run without re-opening every sidecar.
 */
async function computeGroundingStats(
  runDir: string,
  deliverables: PlanDeliverable[],
): Promise<GroundingStats> {
  const stats: GroundingStats = {
    required_png_count: 0,
    grounded_png_count: 0,
    edited_png_count: 0,
    generated_png_count: 0,
  }
  for (const d of deliverables) {
    if (d.required === false) continue
    if (!d.file.toLowerCase().endsWith(".png")) continue
    stats.required_png_count++
    const candidates = [
      path.join(runDir, d.file),
      path.join(runDir, "artifacts", d.file.replace(/^artifacts\//, "")),
    ]
    let sidecarPath: string | null = null
    for (const c of candidates) {
      try {
        const s = await fs.stat(`${c}.json`)
        if (s.isFile()) {
          sidecarPath = `${c}.json`
          break
        }
      } catch {
        // try next
      }
    }
    if (!sidecarPath) continue
    const raw = await readMaybe(sidecarPath)
    if (!raw) continue
    try {
      const sc = JSON.parse(raw) as {
        tool?: string
        references?: Array<{ path?: string }>
      }
      if (sc.tool === "image_edit") stats.edited_png_count++
      if (sc.tool === "image_generate") stats.generated_png_count++
      if (Array.isArray(sc.references) && sc.references.length > 0) {
        stats.grounded_png_count++
      }
    } catch {
      // malformed sidecar — skip
    }
  }
  return stats
}

function renderIndexHtml(args: {
  runId: string
  brief: string
  generatedAt: string
  finalDir: string
  htmlLang: string
  items: ManifestItem[]
  critique: Record<string, unknown> | null
  pngDeliverables: Array<{ id: string; rel: string; purpose: string }>
  researchAssets: ResearchAsset[]
  galleryHref: string | null
}): string {
  const verdict = (args.critique?.verdict as string | undefined) ?? "n/a"
  const galleryLink = args.galleryHref
    ? `<a class="gallery-link" href="${escapeAttr(args.galleryHref)}">Open full gallery →</a>`
    : `<span class="gallery-link missing">Gallery not generated</span>`
  const replayBanner = `<a href="replay.html" style="display:flex;align-items:center;gap:18px;margin:18px 0 22px;padding:18px 24px;background:linear-gradient(90deg,#0b3d72 0%,#15263f 100%);color:#f4f6f8;text-decoration:none;border-radius:8px;border:1px solid #13a8c2;box-shadow:0 0 36px rgba(19,168,194,0.25);font-family:ui-monospace,'SF Mono',Menlo,monospace;letter-spacing:0.05em;">
    <span style="font-size:32px;line-height:1;color:#13a8c2;">▶</span>
    <span style="flex:1;">
      <span style="display:block;font-size:11px;letter-spacing:0.3em;color:#13a8c2;text-transform:uppercase;">One more thing · System Replay</span>
      <span style="display:block;font-size:18px;font-weight:600;margin-top:4px;">Watch the 5 agents build this — cinematic mission control</span>
      <span style="display:block;font-size:11px;color:#93a0b1;margin-top:4px;">Bus photons · prompt X-ray · reference bonds · rubric radar · sha256 lock-in</span>
    </span>
    <span style="font-size:11px;color:#6b7785;letter-spacing:0.2em;text-transform:uppercase;">Press SPACE →</span>
  </a>`

  const thumbs = args.pngDeliverables.map((p) => {
    return `<figure class="thumb">
      <a href="${escapeAttr(p.rel)}"><img src="${escapeAttr(p.rel)}" alt="${escapeAttr(p.id)}"></a>
      <figcaption><strong>${escapeHtml(p.id)}</strong><br><span>${escapeHtml(p.purpose || "")}</span></figcaption>
    </figure>`
  }).join("\n")

  // Group archived prior-round versions under artifacts/_revisions/r<N>/ so the
  // index can show a "Revisions history" section. This lets reviewers compare
  // v1 vs. v2 (and beyond) directly — v2 is at the live path, v1 (and earlier)
  // live under _revisions. Skip sidecar .json files (they accompany each PNG
  // and would double the entry count); the JSON link is one click away in the
  // package manifest if anyone needs it.
  const revisionsByRound = new Map<number, Array<{ rel: string; isImage: boolean }>>()
  for (const it of args.items) {
    const rel = path.relative(args.finalDir, it.path).split(path.sep).join("/")
    const m = /(?:^|\/)artifacts\/_revisions\/r(\d+)\/(.+)$/.exec(rel)
    if (!m) continue
    const round = parseInt(m[1], 10)
    if (!Number.isFinite(round)) continue
    if (rel.endsWith(".json")) continue // sidecars only; image link to the PNG
    if (!revisionsByRound.has(round)) revisionsByRound.set(round, [])
    revisionsByRound.get(round)!.push({
      rel,
      isImage: /\.(png|jpe?g|webp|gif)$/i.test(rel),
    })
  }
  const revisionsHtml = revisionsByRound.size === 0
    ? ""
    : `<div class="revisions">
        <h2>Revisions history (${[...revisionsByRound.keys()].length} round${revisionsByRound.size > 1 ? "s" : ""})</h2>
        <p class="muted">Prior-round PNGs preserved when Designer re-rendered after a Critic fail. The live versions above are the latest revision; earlier revisions are archived here for v1 vs. v2 comparison.</p>
        ${[...revisionsByRound.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([round, entries]) => {
            entries.sort((a, b) => a.rel.localeCompare(b.rel))
            const list = entries.map((e) => {
              if (e.isImage) {
                return `<figure class="rev-thumb">
                  <a href="${escapeAttr(e.rel)}"><img src="${escapeAttr(e.rel)}" alt="${escapeAttr(e.rel)}"></a>
                  <figcaption>${escapeHtml(path.basename(e.rel))}</figcaption>
                </figure>`
              }
              return `<a class="rev-link" href="${escapeAttr(e.rel)}">${escapeHtml(path.basename(e.rel))}</a>`
            }).join("\n")
            return `<section><h3>round ${round}</h3><div class="rev-grid">${list}</div></section>`
          })
          .join("\n")}
      </div>`

  const assetSidebar = args.researchAssets.length === 0
    ? `<p class="muted">No reference assets recorded.</p>`
    : `<ul class="assets">${args.researchAssets.map((a) => {
        const href = `research/assets/${escapeAttr(a.file)}`
        const lock = a.do_not_replace ? `<span class="lock">do-not-replace</span>` : ""
        const edit = a.allowed_for_edit ? `<span class="edit">edit-OK</span>` : `<span class="lock">no-edit</span>`
        const kindLabel = a.kind ? `<span class="kind">${escapeHtml(a.kind)}</span>` : ""
        return `<li>
          <a href="${href}"><img src="${href}" alt="${escapeAttr(a.id)}"></a>
          <div class="meta">
            <strong>${escapeHtml(a.id)}</strong> ${kindLabel} ${lock} ${edit}
            ${a.description ? `<div class="muted">${escapeHtml(a.description)}</div>` : ""}
            ${a.source_url ? `<div class="muted"><a href="${escapeAttr(a.source_url)}">source</a></div>` : ""}
          </div>
        </li>`
      }).join("\n")}</ul>`

  // List the remaining files (research/, plan/, review/, etc.) grouped by top dir.
  const grouped = new Map<string, ManifestItem[]>()
  for (const it of args.items) {
    const rel = path.relative(args.finalDir, it.path).split(path.sep)
    const top = rel.length > 1 ? rel[0] : "root"
    if (!grouped.has(top)) grouped.set(top, [])
    grouped.get(top)!.push(it)
  }
  const supportingFiles: string[] = []
  for (const g of ["root", ...[...grouped.keys()].filter((k) => k !== "root" && k !== "artifacts").sort()]) {
    const list = grouped.get(g)
    if (!list) continue
    list.sort((a, b) => a.path.localeCompare(b.path))
    supportingFiles.push(`<section><h3>${escapeHtml(g)}</h3><ul>`)
    for (const it of list) {
      const href = path.relative(args.finalDir, it.path).split(path.sep).join("/")
      const display = path.basename(it.path)
      supportingFiles.push(
        `<li><a href="${escapeAttr(href)}">${escapeHtml(display)}</a> <span class="meta">${it.size_bytes.toLocaleString()} bytes · ${escapeHtml(it.kind)}</span></li>`,
      )
    }
    supportingFiles.push(`</ul></section>`)
  }

  return `<!DOCTYPE html>
<html lang="${escapeAttr(args.htmlLang)}">
<head>
<meta charset="utf-8">
<title>AI Design Harness · ${escapeHtml(args.runId)}</title>
<style>
  :root { --ink:#0d1117; --muted:#5b6470; --line:#e5e7eb; --accent:#1f2937; --paper:#fafafa; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "PingFang SC", "Source Han Sans", system-ui, sans-serif; color: var(--ink); margin: 0; padding: 40px 56px 96px; max-width: 1320px; line-height: 1.55; background:#fff; }
  h1 { font-size: 30px; letter-spacing: -0.01em; margin: 0 0 6px; }
  .runid { font-family: ui-monospace, "SF Mono", Menlo, monospace; color: var(--muted); font-size: 12px; }
  .brief { background: #f6f7f9; border-left: 3px solid var(--accent); padding: 14px 18px; border-radius: 6px; margin: 20px 0; font-size: 15px; }
  .verdict { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .verdict.pass { background: #e6f4ea; color: #1b5e20; }
  .verdict.fail { background: #fdecea; color: #b00020; }
  .gallery-link { display: inline-block; margin: 12px 0 24px; padding: 10px 16px; background: var(--ink); color:#fff; text-decoration: none; border-radius: 6px; font-weight: 600; }
  .gallery-link.missing { background: #fdecea; color: #b00020; }
  .layout { display: grid; grid-template-columns: 1fr 320px; gap: 32px; margin-top: 16px; }
  @media (max-width: 960px) { .layout { grid-template-columns: 1fr; } }
  .gallery h2, .sidebar h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--accent); margin: 0 0 12px; }
  .thumb-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 16px; }
  .thumb { margin: 0; background: var(--paper); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
  .thumb img { width: 100%; height: 220px; object-fit: cover; display: block; background:#f0efed; }
  .thumb figcaption { padding: 10px 12px; font-size: 12px; }
  .thumb figcaption span { color: var(--muted); }
  .sidebar { border-left: 1px solid var(--line); padding-left: 28px; }
  .assets { margin: 0; padding: 0; list-style: none; }
  .assets li { display: grid; grid-template-columns: 56px 1fr; gap: 12px; padding: 12px 0; border-bottom: 1px dashed var(--line); }
  .assets img { width: 56px; height: 56px; object-fit: contain; background: var(--paper); border-radius: 4px; }
  .assets .kind, .assets .lock, .assets .edit { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 10px; margin-right: 4px; font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  .assets .kind { background: #eef2ff; color: #3730a3; }
  .assets .lock { background: #fdecea; color: #b00020; }
  .assets .edit { background: #e6f4ea; color: #1b5e20; }
  .muted { color: var(--muted); font-size: 12px; }
  .supporting { margin-top: 48px; border-top: 1px solid var(--line); padding-top: 24px; }
  .supporting h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--accent); margin: 0 0 12px; }
  .supporting section h3 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 16px 0 6px; font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  .supporting ul { margin: 0; padding: 0; list-style: none; }
  .supporting li { padding: 4px 0; border-bottom: 1px dashed var(--line); display: flex; justify-content: space-between; gap: 16px; }
  .supporting li a { color: var(--ink); text-decoration: none; }
  .supporting li a:hover { text-decoration: underline; }
  .meta { color: var(--muted); font-size: 12px; font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  .revisions { margin-top: 48px; border-top: 1px solid var(--line); padding-top: 24px; }
  .revisions h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--accent); margin: 0 0 6px; }
  .revisions section h3 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 18px 0 8px; font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  .rev-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
  .rev-thumb { margin: 0; background: var(--paper); border: 1px dashed var(--line); border-radius: 6px; overflow: hidden; }
  .rev-thumb img { width: 100%; height: 160px; object-fit: cover; display: block; background:#f0efed; }
  .rev-thumb figcaption { padding: 6px 8px; font-size: 11px; color: var(--muted); font-family: ui-monospace, "SF Mono", Menlo, monospace; word-break: break-all; }
  .rev-link { display: inline-block; padding: 4px 8px; border: 1px dashed var(--line); border-radius: 4px; font-size: 12px; color: var(--ink); text-decoration: none; }
  footer { color: var(--muted); font-size: 12px; margin-top: 48px; }
</style>
</head>
<body>
  <h1>AI Design Harness · Final Delivery</h1>
  <div class="runid">runId: ${escapeHtml(args.runId)} · generated ${escapeHtml(args.generatedAt)} · critic verdict <span class="verdict ${verdict === "pass" ? "pass" : "fail"}">${escapeHtml(String(verdict))}</span></div>
  <div class="brief"><strong>Brief.</strong> ${escapeHtml(args.brief)}</div>
  ${replayBanner}
  ${galleryLink}
  <div class="layout">
    <div class="gallery">
      <h2>PNG image set (${args.pngDeliverables.length})</h2>
      <div class="thumb-grid">
        ${thumbs || `<p class="muted">No PNG deliverables found.</p>`}
      </div>
    </div>
    <aside class="sidebar">
      <h2>Reference assets (${args.researchAssets.length})</h2>
      ${assetSidebar}
    </aside>
  </div>
  ${revisionsHtml}
  <div class="supporting">
    <h2>Supporting files</h2>
    ${supportingFiles.join("\n")}
  </div>
  <footer>Open <code>package-manifest.json</code> for a full inventory with checksums.</footer>
</body>
</html>
`
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}
function escapeAttr(s: string): string {
  return escapeHtml(s)
}

function renderTechNotes(args: {
  runId: string
  brief: string
  critique: Record<string, unknown> | null
  itemCount: number
  totalBytes: number
  generatedAt: string
  pngCount: number
  assetCount: number
  grounding: GroundingStats
  archivedRevisionCount: number
  revisionRoundCounts: Record<string, number>
}): string {
  const scores = (args.critique?.scores ?? {}) as Record<string, number>
  const verdict = (args.critique?.verdict ?? "n/a") as string
  const hardFail = (args.critique?.hard_fail ?? false) as boolean
  const patchList = ((args.critique?.patch_list as Array<{ issue?: string }>) ?? [])
    .map((p, i) => `${i + 1}. ${p.issue ?? ""}`)
    .join("\n")
  const scoreLines = Object.entries(scores)
    .map(([k, v]) => `- ${k}: ${v}/5`)
    .join("\n")
  const g = args.grounding
  const revisionLines = Object.entries(args.revisionRoundCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([round, n]) => `- ${round}: ${n} archived PNG${n === 1 ? "" : "s"}`)
    .join("\n")
  return `# Technical Notes · Run ${args.runId}

Generated: ${args.generatedAt}

## Brief
${args.brief}

## Final critique
- Verdict: **${verdict}**
- hard_fail: ${hardFail}

${scoreLines || "_(no critique scores available)_"}

## Reference grounding
- Required PNGs: ${g.required_png_count}
- Grounded (sidecar has references): ${g.grounded_png_count}
- Produced via image_edit: ${g.edited_png_count}
- Produced via image_generate: ${g.generated_png_count}

## Revision history
- Archived prior-round PNGs: ${args.archivedRevisionCount}
${revisionLines || "- _(no revisions; v1 was accepted)_"}

The live PNGs above are the latest revision. Prior versions are preserved under \`artifacts/_revisions/r<round>/\` so reviewers can compare v1 vs. v2 (or beyond).

## Outstanding issues
${patchList || "_(none)_"}

## Inventory
- Total files: ${args.itemCount}
- PNG deliverables: ${args.pngCount}
- Reference assets preserved: ${args.assetCount}
- Total bytes: ${args.totalBytes.toLocaleString()}

See \`package-manifest.json\` for sha256 of every file.
`
}

export default tool({
  description:
    "Package the final deliverable set. Headline deliverable is the PNG image set + 00-gallery.html. " +
    "Also copies the research/assets/ library so reviewers can see what reference material was preserved. " +
    "Writes outputs/runs/<runId>/final/{00-index.html, package-manifest.json, 11-technical-notes.md}.",
  args: {
    runId: tool.schema.string(),
    runDir: tool.schema
      .string()
      .describe(
        "Absolute path to the run directory (paths.runDir from run_init response). " +
        "Source of all artifacts, research, plan and review data to be packaged.",
      ),
    finalDir: tool.schema
      .string()
      .describe(
        "Absolute path to the final output directory (paths.finalDir from run_init response). " +
        "All packaged files and the index HTML are written here.",
      ),
  },
  async execute(args) {
    const runDir = args.runDir
    const finalDir = args.finalDir

    // Clear stale outputs to honour the "overwrite on every call" protocol.
    await rmrf(finalDir)
    await fs.mkdir(finalDir, { recursive: true })

    const sources: Array<{ src: string; dst: string }> = [
      { src: path.join(runDir, "brief.json"), dst: path.join(finalDir, "00-brief.json") },
      {
        src: path.join(runDir, "research", "research.md"),
        dst: path.join(finalDir, "research", "research.md"),
      },
      {
        src: path.join(runDir, "research", "evidence.json"),
        dst: path.join(finalDir, "research", "evidence.json"),
      },
      {
        src: path.join(runDir, "research", "brand_lock.md"),
        dst: path.join(finalDir, "research", "brand_lock.md"),
      },
      {
        src: path.join(runDir, "research", "assets"),
        dst: path.join(finalDir, "research", "assets"),
      },
      {
        src: path.join(runDir, "plan", "design_system.json"),
        dst: path.join(finalDir, "plan", "design_system.json"),
      },
      {
        src: path.join(runDir, "plan", "design_plan.json"),
        dst: path.join(finalDir, "plan", "design_plan.json"),
      },
      {
        src: path.join(runDir, "plan", "acceptance_criteria.md"),
        dst: path.join(finalDir, "plan", "acceptance_criteria.md"),
      },
      {
        src: path.join(runDir, "plan", "task_breakdown.md"),
        dst: path.join(finalDir, "plan", "task_breakdown.md"),
      },
      {
        src: path.join(runDir, "plan", "deliverable_manifest.json"),
        dst: path.join(finalDir, "plan", "deliverable_manifest.json"),
      },
      {
        src: path.join(runDir, "artifacts"),
        dst: path.join(finalDir, "artifacts"),
      },
      {
        src: path.join(runDir, "bus.jsonl"),
        dst: path.join(finalDir, "bus.jsonl"),
      },
    ]

    const items: ManifestItem[] = []
    for (const s of sources) {
      const copied = await copyTree(s.src, s.dst)
      items.push(...copied)
    }

    // Copy ALL critique rounds (not just the latest), so reviewers can see iteration history.
    let parsedLatestCritique: Record<string, unknown> | null = null
    try {
      const reviewEntries = await fs.readdir(path.join(runDir, "review"))
      for (const name of reviewEntries) {
        if (critiqueRoundNumber(name) < 0) continue
        const copied = await copyTree(
          path.join(runDir, "review", name),
          path.join(finalDir, "review", name),
        )
        items.push(...copied)
      }
    } catch {
      // review dir may not exist on aborted runs
    }
    const latest = await readLatestCritique(path.join(runDir, "review"))
    parsedLatestCritique = latest.parsed

    // Read brief for the index page and pick a default html lang.
    const briefRaw = (await readMaybe(path.join(runDir, "brief.json"))) ?? "{}"
    let briefText = "(no brief)"
    let htmlLang = "en"
    try {
      const parsedBrief = JSON.parse(briefRaw) as {
        brief?: string
        resolvedScope?: { language?: string }
      }
      briefText = parsedBrief.brief ?? briefText
      const lang = parsedBrief.resolvedScope?.language
      if (lang === "zh" || lang === "zh-CN") htmlLang = "zh-CN"
      else if (lang === "en") htmlLang = "en"
      else if (lang === "zh+en" || lang === "mixed" || lang === "bilingual") htmlLang = "zh-CN"
      else if (/[\u4e00-\u9fff]/.test(briefText)) htmlLang = "zh-CN"
    } catch {
      // ignore
    }

    // Build the PNG thumbnail list from the plan deliverables (only required PNGs).
    const deliverables = await readPlanDeliverables(runDir)
    const pngDeliverables: Array<{ id: string; rel: string; purpose: string }> = []
    for (const d of deliverables) {
      if (d.required === false) continue
      if (!d.file.toLowerCase().endsWith(".png")) continue
      // Make the path relative to the final/00-index.html location.
      // d.file is typically "artifacts/<sub>/file.png" — keep that prefix; if it's a bare basename we also accept it.
      const rel = d.file.startsWith("artifacts/")
        ? d.file
        : `artifacts/${d.file.replace(/^\.\//, "")}`
      pngDeliverables.push({ id: d.id, rel, purpose: d.purpose ?? "" })
    }

    const researchAssets = await readResearchAssets(runDir)
    // Compute grounding stats by walking sidecars in the live run dir; final/
    // is a copy so stats are identical, but reading the source is cheaper.
    const groundingStats = await computeGroundingStats(runDir, deliverables)

    // Detect the gallery HTML location for the headline link.
    const galleryRel = "artifacts/00-gallery.html"
    let galleryHref: string | null = null
    try {
      await fs.stat(path.join(finalDir, galleryRel))
      galleryHref = galleryRel
    } catch {
      galleryHref = null
    }

    // Count archived prior-round PNGs (per round) so the manifest + tech notes
    // can summarise revision history at a glance. Sidecars (.png.json) are
    // excluded — they double-count each archived image.
    const revisionRoundCounts: Record<string, number> = {}
    for (const it of items) {
      const rel = path.relative(finalDir, it.path).split(path.sep).join("/")
      const m = /(?:^|\/)artifacts\/_revisions\/r(\d+)\//.exec(rel)
      if (!m) continue
      if (!rel.toLowerCase().endsWith(".png")) continue
      const key = `r${m[1]}`
      revisionRoundCounts[key] = (revisionRoundCounts[key] ?? 0) + 1
    }
    const archivedRevisionCount = Object.values(revisionRoundCounts).reduce(
      (s, n) => s + n,
      0,
    )

    const generatedAt = new Date().toISOString()
    const indexHtml = renderIndexHtml({
      runId: args.runId,
      brief: briefText,
      generatedAt,
      finalDir,
      htmlLang,
      items,
      critique: parsedLatestCritique,
      pngDeliverables,
      researchAssets,
      galleryHref,
    })
    const indexPath = path.join(finalDir, "00-index.html")
    await fs.writeFile(indexPath, indexHtml, "utf8")

    // Best-effort: build the cinematic replay.html. Imported dynamically so a
    // failure here never fails the whole package step.
    let replayInfo: { path: string; bytes: number; events: number; duration: number } | null = null
    try {
      const here = fileURLToPath(import.meta.url)
      const replayMod = (await import(
        path.resolve(path.dirname(here), "..", "..", "scripts", "build_replay.ts")
      )) as { buildReplayFor: (dir: string, opts?: { quiet?: boolean }) => Promise<typeof replayInfo extends infer T ? Exclude<T, null> : never> }
      replayInfo = await replayMod.buildReplayFor(finalDir, { quiet: true })
    } catch (err) {
      console.warn(
        "[export_package] replay build skipped:",
        err instanceof Error ? err.message : err,
      )
    }

    const techNotes = renderTechNotes({
      runId: args.runId,
      brief: briefText,
      critique: parsedLatestCritique,
      itemCount: items.length,
      totalBytes: items.reduce((s, i) => s + i.size_bytes, 0),
      generatedAt,
      pngCount: pngDeliverables.length,
      assetCount: researchAssets.length,
      grounding: groundingStats,
      archivedRevisionCount,
      revisionRoundCounts,
    })
    const techNotesPath = path.join(finalDir, "11-technical-notes.md")
    await fs.writeFile(techNotesPath, techNotes, "utf8")

    // Hash the post-write final files so package-manifest is a complete inventory.
    const tail: ManifestItem[] = []
    for (const p of [indexPath, techNotesPath]) {
      const buf = await fs.readFile(p)
      tail.push({
        path: p,
        size_bytes: buf.length,
        sha256: createHash("sha256").update(buf).digest("hex"),
        kind: path.extname(p).slice(1) || "bin",
      })
    }

    const allItems = [...items, ...tail]
    const manifest = {
      runId: args.runId,
      generated_at: generatedAt,
      brief: briefText,
      html_lang: htmlLang,
      verdict: parsedLatestCritique?.verdict ?? "n/a",
      hard_fail: parsedLatestCritique?.hard_fail ?? false,
      latest_round: latest.round,
      item_count: allItems.length,
      png_count: pngDeliverables.length,
      asset_count: researchAssets.length,
      grounded_count: groundingStats.grounded_png_count,
      edited_count: groundingStats.edited_png_count,
      generated_count: groundingStats.generated_png_count,
      gallery_href: galleryHref,
      archived_revision_png_count: archivedRevisionCount,
      archived_revision_rounds: revisionRoundCounts,
      total_bytes: allItems.reduce((s, i) => s + i.size_bytes, 0),
      items: allItems,
    }
    const manifestPath = path.join(finalDir, "package-manifest.json")
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8")

    return JSON.stringify(
      {
        ok: true,
        runId: args.runId,
        finalDir,
        indexHtml: indexPath,
        manifest: manifestPath,
        item_count: allItems.length,
        png_count: pngDeliverables.length,
        asset_count: researchAssets.length,
        grounded_count: groundingStats.grounded_png_count,
        edited_count: groundingStats.edited_png_count,
        generated_count: groundingStats.generated_png_count,
        gallery_href: galleryHref,
        latest_round: latest.round,
        verdict: parsedLatestCritique?.verdict ?? "n/a",
        archived_revision_png_count: archivedRevisionCount,
        archived_revision_rounds: revisionRoundCounts,
      },
      null,
      2,
    )
  },
})
