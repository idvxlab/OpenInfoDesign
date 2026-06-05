/**
 * scripts/build_replay.ts — Cinematic single-focus replay generator.
 *
 * Produces `replay.html` inside `outputs/<runId>/final/` (or any folder that
 * contains the canonical `00-brief.json`, `bus.jsonl`, `research/assets/`,
 * `plan/`, `review/`, `artifacts/`).
 *
 * The replay is a scene-driven film, NOT a live dashboard. Each scene has a
 * deterministic duration and ONE focal element. Transitions are crossfades.
 * No image is ever cropped (object-fit: contain everywhere).
 *
 * Usage:
 *   tsx scripts/build_replay.ts <runDir>
 *   pnpm replay:build outputs/sii-replay/final
 */

import fs from "node:fs/promises"
import path from "node:path"

// ============================================================
// Types
// ============================================================

type BusMessage = {
  messageId: string
  ts: string
  from: string
  to: string
  type: string
  phase?: string
  severity?: string
  round?: number
  summary?: string
}

type Asset = {
  id: string
  file: string
  kind?: string
  do_not_replace?: boolean
  description?: string
  sha256?: string
  source_url?: string
  source_page_url?: string
  // Replay-only fields filled during readSources for safe img-src use.
  // `resolvedFile` is a path relative to runDir that has been verified to
  // exist on disk (e.g. "research/assets/official-logo.png"). When the
  // manifest's `file` does not match any on-disk asset we leave this null
  // so the renderer can skip rather than emit broken <img> tags.
  resolvedFile?: string | null
}

type ArtifactItem = {
  id: string
  // path / file may be set, may carry an "artifacts/" prefix or not depending
  // on the run's schema generation. Treat both as candidates.
  path?: string
  file?: string
  sidecar?: string
  kind?: string
  tool?: "image_edit" | "image_generate" | string
  // Some manifests carry per-item references; either a string[] of asset IDs
  // or a string[] of "research/assets/<name>" paths. The replay merges these
  // with sidecar references for the per-design ref-block.
  reference_assets?: string[]
  references?: Array<string | { path?: string; sha256?: string }>
  size?: string
  purpose?: string
  // Replay-only: relative-to-runDir path that has been verified to exist.
  // Renderer uses this for the <img src> instead of the raw manifest value.
  resolvedPath?: string | null
}

type Sidecar = {
  tool: string
  id: string
  purpose?: string
  prompt: string
  references?: Array<{ path?: string; sha256?: string; bytes?: number }>
}

type Critique = {
  round: number
  verdict: string
  scores: Record<string, number>
  score_thresholds: Record<string, number>
  hard_fail?: boolean
}

type PaletteToken = { name: string; hex: string; role?: string }

type DesignSystem = {
  palette?: { tokens?: PaletteToken[] }
  motif?: { name?: string }
  motif_system?: { name?: string; description?: string }
  lockup?: {
    string_zh?: string
    string_en?: string
    tagline_zh?: string
    tagline_en?: string
  }
  system_thesis?: string
  voice?: { tone_tags?: string[] }
}

type Sources = {
  runDir: string
  runId: string
  brief: string
  generatedAt: string
  bus: BusMessage[]
  assets: Asset[]
  artifacts: ArtifactItem[]
  sidecars: Record<string, Sidecar | null>
  critique: Critique | null
  designSystem: DesignSystem | null
  packageStats: { files: number; bytes: number; sha256: string | null }
}

// ============================================================
// Helpers
// ============================================================

async function readJSON<T = unknown>(p: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(p, "utf8")) as T
  } catch {
    return null
  }
}

async function readJSONL<T = unknown>(p: string): Promise<T[]> {
  try {
    const raw = await fs.readFile(p, "utf8")
    return raw
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as T)
  } catch {
    return []
  }
}

async function dirExists(p: string): Promise<boolean> {
  try {
    const s = await fs.stat(p)
    return s.isDirectory()
  } catch {
    return false
  }
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const s = await fs.stat(p)
    return s.isFile()
  } catch {
    return false
  }
}

/**
 * Try each candidate path (relative to runDir) and return the first one that
 * actually exists on disk. Returns the relative path (NOT the absolute one)
 * so the caller can emit it as a same-origin <img src>. Returns null if no
 * candidate exists.
 */
async function resolveExisting(
  runDir: string,
  candidates: Array<string | undefined | null>,
): Promise<string | null> {
  const seen = new Set<string>()
  for (const c of candidates) {
    if (!c || typeof c !== "string") continue
    // Normalise: strip leading "./", collapse "//", keep relative.
    const rel = c.replace(/^\.\//, "").replace(/\\/g, "/").replace(/\/+/g, "/")
    if (!rel || seen.has(rel)) continue
    seen.add(rel)
    if (path.isAbsolute(rel)) continue // never emit absolute paths in HTML
    if (await fileExists(path.join(runDir, rel))) return rel
  }
  return null
}

function findAssetByPath(assets: Asset[], refPath: string): Asset | null {
  if (!refPath) return null
  const base = path.basename(refPath)
  return assets.find((a) => a.file === base) ?? null
}

/**
 * Build the list of plausible relative paths for an artifact image, in
 * priority order. We try the manifest's `path`, the manifest's `file`, and
 * variants with/without an `artifacts/` prefix because different harness
 * generations have used different conventions:
 *
 *   path: "artifacts/edits/01-foo.png"   (current)
 *   path: "edits/01-foo.png"             (intermediate)
 *   file: "edits/01-foo.png"             (older)
 *   file: "artifacts/edits/01-foo.png"   (SII manual run)
 *
 * Files always live at <runDir>/artifacts/<subdir>/<name> on disk, so we
 * also try the bare basename inside common subdirs.
 */
function artifactPathCandidates(item: ArtifactItem): string[] {
  const candidates: string[] = []
  const push = (p?: string | null) => {
    if (typeof p === "string" && p.length > 0) candidates.push(p)
  }
  const variants = (p?: string) => {
    if (!p) return
    push(p)
    // Add a `artifacts/` prefix if the path is missing it but looks like an artifact location.
    if (!p.startsWith("artifacts/")) push(`artifacts/${p}`)
    // And drop the leading `artifacts/` in case the file lives under a sub-root.
    if (p.startsWith("artifacts/")) push(p.slice("artifacts/".length))
  }
  variants(item.path)
  variants(item.file)
  if (item.sidecar) {
    // Sidecar path mirrors image path: "artifacts/edits/01-foo.png.json"
    const inferred = item.sidecar.replace(/\.json$/i, "")
    variants(inferred)
  }
  // Last-ditch: try common subdirs with the bare basename.
  const base = path.basename(item.path ?? item.file ?? "")
  if (base) {
    for (const sub of ["artifacts/edits", "artifacts/generated-images", "artifacts"]) {
      candidates.push(`${sub}/${base}`)
    }
  }
  return candidates
}

// ============================================================
// Data loading
// ============================================================

async function readSources(runDir: string, opts: { quiet?: boolean } = {}): Promise<Sources> {
  const warn = opts.quiet ? () => {} : (m: string) => console.warn(`[build_replay] ${m}`)
  const briefFile =
    (await readJSON<{ brief?: string; runId?: string }>(path.join(runDir, "00-brief.json"))) ??
    (await readJSON<{ brief?: string; runId?: string }>(path.join(runDir, "brief.json"))) ??
    {}
  const bus = await readJSONL<BusMessage>(path.join(runDir, "bus.jsonl"))
  const assetsManifest = await readJSON<{ assets?: Asset[] }>(
    path.join(runDir, "research", "assets", "manifest.json"),
  )
  const artifactManifest = await readJSON<{ items?: ArtifactItem[] }>(
    path.join(runDir, "artifacts", "artifact-manifest.json"),
  )
  const designSystem = await readJSON<DesignSystem>(
    path.join(runDir, "plan", "design_system.json"),
  )
  const packageManifest = await readJSON<{
    generated_at?: string
    items?: Array<{ size_bytes: number; sha256: string; path: string }>
  }>(path.join(runDir, "package-manifest.json"))

  // Latest critique
  let critique: Critique | null = null
  const reviewDir = path.join(runDir, "review")
  if (await dirExists(reviewDir)) {
    const entries = await fs.readdir(reviewDir)
    const rounds = entries
      .map((n) => /^critique_round_(\d+)\.json$/.exec(n))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ name: m[0], round: parseInt(m[1], 10) }))
      .sort((a, b) => b.round - a.round)
    // Prefer the highest-numbered round that PASSED, else the latest
    for (const r of rounds) {
      const c = await readJSON<Critique>(path.join(reviewDir, r.name))
      if (c && c.verdict === "pass") {
        critique = c
        break
      }
    }
    if (!critique && rounds.length > 0) {
      critique = await readJSON<Critique>(path.join(reviewDir, rounds[0].name))
    }
  }

  // Sidecars
  // Accept either explicit kind:"png" OR a .png path/file/sidecar (schema varied across runs).
  const allItems = artifactManifest?.items ?? []
  const artifacts: ArtifactItem[] = allItems.filter((i) => {
    if (i.kind === "png") return true
    const p = i.path ?? i.file
    if (typeof p === "string" && p.toLowerCase().endsWith(".png")) return true
    if (typeof i.sidecar === "string" && i.sidecar.toLowerCase().endsWith(".png.json")) return true
    return false
  })

  // Resolve a real on-disk path for every artifact image, trying every known
  // schema variant. If none exists we mark resolvedPath null and warn — the
  // renderer will then skip that <img> rather than emit a broken src.
  for (const a of artifacts) {
    const candidates = artifactPathCandidates(a)
    const resolved = await resolveExisting(runDir, candidates)
    a.resolvedPath = resolved
    if (!resolved) {
      warn(
        `artifact "${a.id}" image not found on disk; tried: ${candidates.slice(0, 6).join(", ")}`,
      )
    }
  }

  // Read sidecars. Also try a few path variants since `sidecar` field can be
  // missing or stale on older manifests — but the .png.json typically sits
  // next to the .png.
  const sidecars: Record<string, Sidecar | null> = {}
  for (const a of artifacts) {
    const sidecarCandidates: string[] = []
    if (a.sidecar) sidecarCandidates.push(a.sidecar)
    if (a.resolvedPath) sidecarCandidates.push(`${a.resolvedPath}.json`)
    if (a.path) sidecarCandidates.push(`${a.path}.json`)
    if (a.file) sidecarCandidates.push(`${a.file}.json`)
    const sidecarRel = await resolveExisting(runDir, sidecarCandidates)
    if (sidecarRel) {
      sidecars[a.id] = await readJSON<Sidecar>(path.join(runDir, sidecarRel))
    } else {
      sidecars[a.id] = null
    }
  }

  // Resolve each asset's on-disk location so the renderer can build a
  // verified src. Most runs have research/assets/<file>; we also try a few
  // fallbacks because legacy manifests sometimes include subpaths or hashed
  // filenames.
  const assetList = assetsManifest?.assets ?? []
  for (const asset of assetList) {
    if (!asset.file) continue
    const base = path.basename(asset.file)
    const rel = await resolveExisting(runDir, [
      `research/assets/${asset.file}`,
      `research/assets/${base}`,
      `assets/${asset.file}`,
      asset.file,
    ])
    asset.resolvedFile = rel
    if (!rel) {
      warn(`asset "${asset.id}" file not found on disk (expected research/assets/${asset.file})`)
    }
  }

  // Package roll-up — compute a master sha by hashing all sha256s
  const items = packageManifest?.items ?? []
  const totalBytes = items.reduce((s, i) => s + (i.size_bytes ?? 0), 0)
  let masterSha: string | null = null
  if (items.length) {
    // pick a stable representative artifact sha (the first PNG sidecar-bearing one)
    const png = items.find((i) => i.path.endsWith(".png"))
    masterSha = png?.sha256 ?? items[Math.floor(items.length / 2)].sha256 ?? null
  }

  return {
    runDir,
    runId: briefFile?.runId ?? path.basename(path.dirname(runDir)) ?? path.basename(runDir),
    brief: briefFile?.brief ?? "(no brief)",
    generatedAt: packageManifest?.generated_at ?? new Date().toISOString(),
    bus,
    assets: assetList,
    artifacts,
    sidecars,
    critique,
    designSystem,
    packageStats: { files: items.length, bytes: totalBytes, sha256: masterSha },
  }
}

// ============================================================
// Curation — pick the strongest N designs for the reveal act
// ============================================================

/**
 * Rank artifacts so the reveal scenes hit the strongest 9.
 * Preference order:
 *   1) logo / lockup application (foundation)
 *   2) design-system specimens (color, type, motif) — proves system rigor
 *   3) campaign / event posters — emotional payoff
 *   4) stationery / business card — applied identity
 *   5) signage / 3D — environmental proof
 *   6) digital / web — modern surface
 *   7) social / merch — coverage
 * We aim for a diverse mix in this curated order.
 */
function curateArtifacts(artifacts: ArtifactItem[], target = 9): string[] {
  const score = (a: ArtifactItem): number => {
    const id = a.id.toLowerCase()
    const purpose = (a.purpose ?? "").toLowerCase()
    let s = 0
    if (/logo|lockup/.test(id)) s += 100
    if (/color|palette/.test(id)) s += 90
    if (/typograph|type-spec/.test(id)) s += 85
    if (/motif/.test(id)) s += 80
    if (/campaign|master-visual/.test(id)) s += 75
    if (/event|techfest|open-day|calling/.test(id)) s += 70
    if (/signage|wayfind|lobby|monolith/.test(id)) s += 68
    if (/banner|web-hero|digital/.test(id)) s += 65
    if (/stationery|letterhead|business-card/.test(id)) s += 60
    if (/research-report|report-cover/.test(id)) s += 50
    if (/social/.test(id)) s += 35
    if (/merch|tote|lanyard/.test(id)) s += 30
    if (a.tool === "image_edit") s += 5
    if (/protect|brand-lock|specimen/.test(purpose)) s += 2
    return s
  }
  // Sort by curation score desc, then by id (stable)
  const ordered = [...artifacts].sort((a, b) => {
    const ds = score(b) - score(a)
    if (ds !== 0) return ds
    return a.id.localeCompare(b.id)
  })
  // Take top N, then reorder them by original id (natural numeric flow on screen)
  const chosen = ordered.slice(0, Math.min(target, ordered.length))
  chosen.sort((a, b) => a.id.localeCompare(b.id))
  return chosen.map((a) => a.id)
}

// ============================================================
// HTML rendering
// ============================================================

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function renderHTML(src: Sources): string {
  // -- Build the curated render data ---------------------------------------
  const ds = src.designSystem
  const tokens = ds?.palette?.tokens ?? []
  const motif = ds?.motif_system?.name ?? ds?.motif?.name ?? ""
  const motifDescription = ds?.motif_system?.description ?? ""
  const lockupZh = ds?.lockup?.string_zh ?? "上海创智学院"
  const lockupEn = ds?.lockup?.string_en ?? "Shanghai Innovation Institute"
  const toneTags = ds?.voice?.tone_tags ?? []

  // Build the full list of artifacts, keep image paths relative to replay.html.
  // Skip any artifact whose image we couldn't locate on disk — better to drop
  // it from the reveal than to render a broken thumbnail.
  type RefEntry = { id: string; file: string; sha: string; protected: boolean }
  const allArtifacts = src.artifacts
    .filter((a) => !!a.resolvedPath)
    .map((a) => {
      const sc = src.sidecars[a.id]
      // Merge sidecar refs (object-shaped) with manifest item refs (which
      // may be plain strings — asset IDs or "research/assets/<file>" paths).
      const refCandidates: Array<{ key: string; sha?: string }> = []
      for (const r of sc?.references ?? []) {
        if (r && typeof r === "object" && typeof r.path === "string") {
          refCandidates.push({ key: r.path, sha: r.sha256 })
        }
      }
      for (const r of a.references ?? []) {
        if (typeof r === "string") {
          refCandidates.push({ key: r })
        } else if (r && typeof r === "object" && typeof r.path === "string") {
          refCandidates.push({ key: r.path, sha: r.sha256 })
        }
      }
      for (const id of a.reference_assets ?? []) {
        if (typeof id === "string") refCandidates.push({ key: id })
      }

      // Resolve each ref candidate to an Asset record so we get a verified
      // resolvedFile + id + sha. De-dupe by asset id.
      const seenIds = new Set<string>()
      const refs: RefEntry[] = []
      for (const c of refCandidates) {
        // Look up by basename (handles full paths) and then by id (handles
        // bare asset-id strings like "official-logo-protected").
        const byPath = findAssetByPath(src.assets, c.key)
        const byId =
          byPath ?? src.assets.find((x) => x.id === c.key || x.id === path.basename(c.key, path.extname(c.key)))
        const asset = byId
        if (!asset || !asset.resolvedFile) continue
        if (seenIds.has(asset.id)) continue
        seenIds.add(asset.id)
        refs.push({
          id: asset.id,
          file: asset.resolvedFile,
          sha: (c.sha ?? asset.sha256 ?? "").slice(0, 8),
          protected: !!asset.do_not_replace,
        })
      }

      return {
        id: a.id,
        path: a.resolvedPath as string,
        tool: a.tool ?? sc?.tool ?? "image_generate",
        size: a.size ?? "",
        purpose: a.purpose ?? sc?.purpose ?? "",
        refs,
      }
    })

  // Curated order for the reveal act — restrict to those with an image we
  // could actually load, so the curated 9 are never blanks.
  const renderable = src.artifacts.filter((a) => !!a.resolvedPath)
  const curatedIds = curateArtifacts(renderable, 9)
  const curated = curatedIds
    .map((id) => allArtifacts.find((a) => a.id === id))
    .filter((x): x is (typeof allArtifacts)[number] => !!x)

  // Assets for the research scene (sorted protected-first). Skip any asset
  // that didn't resolve to a real file so we never render broken <img> tags.
  const assets = src.assets
    .filter((a) => !!a.resolvedFile)
    .map((a) => ({
      id: a.id,
      file: a.resolvedFile as string,
      protected: !!a.do_not_replace,
      sha: (a.sha256 ?? "").slice(0, 8),
      kind: a.kind ?? "",
      description: a.description ?? "",
    }))
    .sort((a, b) => (a.protected === b.protected ? 0 : a.protected ? -1 : 1))

  // Critique scores in stable display order
  const rubricOrder = [
    "requirement_coverage",
    "research_compliance",
    "non_duplication",
    "reference_grounding",
    "system_consistency",
    "visual_quality",
    "typography",
    "layout_hierarchy",
    "professionalism",
    "cultural_appropriateness",
    "deliverability",
  ]
  const rubric = rubricOrder
    .filter((d) => src.critique?.scores?.[d] != null)
    .map((d) => ({
      dim: d,
      score: src.critique!.scores[d],
      threshold: src.critique!.score_thresholds?.[d] ?? 4,
    }))

  // Bus messages (compact, for the agents scene overlay)
  const bus = src.bus.map((m) => ({
    from: m.from.replace(/^design-/, ""),
    to: m.to.replace(/^design-/, ""),
    type: m.type,
    summary: (m.summary ?? "").slice(0, 120),
  }))

  // Final data payload for the JS engine
  const data = {
    runId: src.runId,
    brief: src.brief,
    lockupZh,
    lockupEn,
    motif,
    motifDescription,
    tokens,
    toneTags,
    assets,
    curated,
    allArtifacts,
    rubric,
    verdict: src.critique?.verdict ?? "pass",
    bus,
    pkg: src.packageStats,
  }
  const payload = JSON.stringify(data).replace(/</g, "\\u003c").replace(/-->/g, "--\\u003e")

  // -- HTML ----------------------------------------------------------------
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>AI Design Harness · 上海创智学院 · System Replay</title>
<meta name="viewport" content="width=1440">
<style>
  :root {
    --bg: #050610;
    --bg2: #0a0d1a;
    --ink: #0a1a2f;          /* SII frontier-ink */
    --paper: #f4f6fa;        /* SII paper */
    --brand: #004098;        /* SII brand-blue */
    --brand-soft: #1f60c9;
    --amber: #e8a833;        /* SII research-amber */
    --slate: #5a6478;        /* SII cool-slate */
    --stone: #e5e8ed;        /* SII soft-stone */
    --line: rgba(255,255,255,0.10);
    --line-strong: rgba(255,255,255,0.22);
    --text: #e8ecf3;
    --text-dim: #8b95a8;
    --text-soft: #c8d3df;
    --easeOut: cubic-bezier(0.22, 1, 0.36, 1);
    --easeInOut: cubic-bezier(0.65, 0, 0.35, 1);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%; overflow: hidden;
    background: var(--bg); color: var(--text);
    font-family: "Source Han Sans CN","PingFang SC",-apple-system,system-ui,"Segoe UI",sans-serif;
    -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;
  }
  ::selection { background: var(--amber); color: var(--ink); }

  /* Subtle ambient grid */
  body::before {
    content: ""; position: fixed; inset: 0; pointer-events: none; z-index: 0;
    background-image:
      linear-gradient(rgba(255,255,255,0.025) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255,255,255,0.025) 1px, transparent 1px);
    background-size: 80px 80px;
    mask-image: radial-gradient(ellipse at center, black 30%, transparent 90%);
  }
  body::after {
    content: ""; position: fixed; inset: 0; pointer-events: none; z-index: 0;
    background: radial-gradient(ellipse at 50% 30%, rgba(0,64,152,0.18) 0%, transparent 60%);
  }

  /* Chrome (top + bottom overlays) */
  .chrome { position: fixed; left: 0; right: 0; z-index: 30; padding: 18px 32px; display: flex; align-items: center; justify-content: space-between; }
  .chrome.top { top: 0; }
  .chrome.bottom { bottom: 0; flex-direction: column; gap: 10px; align-items: stretch; padding-bottom: 18px; }
  .chrome .sys-tag {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 10px; letter-spacing: 0.35em; color: var(--text-dim);
    display: flex; align-items: center; gap: 12px;
  }
  .chrome .sys-tag .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--amber); box-shadow: 0 0 12px var(--amber); }
  .chrome .act-tag {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 10px; letter-spacing: 0.3em; color: var(--text-dim);
  }
  .chrome .act-tag b { color: var(--text-soft); margin-right: 6px; }

  /* Stage */
  #stage {
    position: relative; z-index: 2; width: 100%; height: 100%;
    display: flex; align-items: center; justify-content: center;
  }
  .scene {
    position: absolute; inset: 0;
    display: flex; align-items: center; justify-content: center;
    opacity: 0; pointer-events: none;
    transition: opacity 0.7s var(--easeInOut);
    padding: 88px 64px 110px;
  }
  .scene.active { opacity: 1; pointer-events: auto; }
  .scene .inner { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; flex-direction: column; }
  .scene .act-label {
    position: absolute; top: 18px; left: 50%; transform: translateX(-50%);
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 10px; letter-spacing: 0.4em; color: var(--text-dim);
  }

  /* --- SCENE: TITLE -------------------------------------------------- */
  #s-title .inner { gap: 24px; }
  #s-title .sii-cjk {
    font-family: "Source Han Serif SC","Songti SC","STZhongsong",serif;
    font-weight: 600; font-size: 96px; letter-spacing: 0.12em;
    color: var(--paper); margin: 0; line-height: 1;
    opacity: 0; transform: translateY(20px);
    animation: titleIn 1.4s var(--easeOut) 0.3s forwards;
  }
  #s-title .sii-en {
    font-family: "Inter", "Helvetica Neue", system-ui, sans-serif;
    font-weight: 300; font-size: 18px; letter-spacing: 0.5em; text-transform: uppercase;
    color: var(--text-soft);
    opacity: 0;
    animation: titleIn 1.2s var(--easeOut) 1.0s forwards;
  }
  #s-title .rule {
    width: 0; height: 1px; background: var(--amber);
    box-shadow: 0 0 8px rgba(232,168,51,0.5);
    animation: ruleIn 1.4s var(--easeOut) 1.6s forwards;
  }
  #s-title .meta {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 10px; letter-spacing: 0.35em; color: var(--text-dim);
    margin-top: 32px;
    opacity: 0;
    animation: titleIn 1.0s var(--easeOut) 2.4s forwards;
  }
  @keyframes titleIn {
    from { opacity: 0; transform: translateY(20px); }
    to   { opacity: 1; transform: translateY(0); }
  }
  @keyframes ruleIn { to { width: 420px; } }

  /* --- SCENE: BRIEF -------------------------------------------------- */
  #s-brief .inner { gap: 36px; max-width: 1080px; text-align: center; }
  #s-brief .quote {
    position: relative;
    font-family: "Source Han Serif SC","Songti SC", serif;
    font-weight: 400; font-size: 38px; line-height: 1.7; letter-spacing: 0.04em;
    color: var(--paper);
  }
  #s-brief .quote::before, #s-brief .quote::after {
    color: var(--amber); font-family: Georgia, serif; font-size: 64px;
    position: absolute; opacity: 0.6;
  }
  #s-brief .quote::before { content: "❝"; top: -28px; left: -32px; }
  #s-brief .quote::after  { content: "❞"; bottom: -56px; right: -32px; }
  #s-brief .who {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 11px; letter-spacing: 0.3em; color: var(--text-dim);
  }

  /* --- SCENE: AGENTS ------------------------------------------------- */
  #s-agents .inner { gap: 12px; }
  #s-agents .topology-wrap {
    position: relative; width: 780px; height: 460px;
  }
  #s-agents svg.topology { width: 100%; height: 100%; }
  .a-node circle.core {
    fill: var(--bg2); stroke: var(--brand); stroke-width: 1.5;
    transition: all 0.6s var(--easeOut);
  }
  .a-node.in circle.core {
    fill: var(--brand); stroke: var(--amber); stroke-width: 2;
    filter: drop-shadow(0 0 12px rgba(232,168,51,0.5));
  }
  .a-node circle.halo {
    fill: none; stroke: var(--amber); stroke-width: 1; opacity: 0;
  }
  .a-node.in circle.halo { animation: haloPulse 2.4s var(--easeInOut) infinite; }
  @keyframes haloPulse {
    0%   { r: 24; opacity: 0.5; }
    100% { r: 56; opacity: 0; }
  }
  .a-node text.name {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 12px; letter-spacing: 0.25em; fill: var(--text-soft); text-anchor: middle;
    opacity: 0; transition: opacity 0.6s var(--easeOut) 0.2s;
  }
  .a-node text.role {
    font-size: 9px; letter-spacing: 0.2em; fill: var(--text-dim); text-anchor: middle;
    opacity: 0; transition: opacity 0.6s var(--easeOut) 0.4s;
  }
  .a-node.in text.name, .a-node.in text.role { opacity: 1; }
  .a-edge { stroke: var(--line-strong); stroke-width: 1; stroke-dasharray: 3 5; opacity: 0; transition: opacity 0.8s var(--easeOut); }
  .a-edge.in { opacity: 0.5; }
  #s-agents .caption {
    margin-top: 24px;
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 12px; letter-spacing: 0.18em; color: var(--text-soft);
  }
  #s-agents .caption b { color: var(--amber); font-weight: 600; }

  /* --- SCENE: RESEARCH ------------------------------------------------ */
  #s-research .inner { gap: 32px; }
  #s-research .ref-row {
    display: flex; gap: 18px; flex-wrap: nowrap; max-width: 1280px; justify-content: center;
  }
  #s-research .ref-card {
    width: 180px; height: 220px; background: var(--bg2);
    border: 1px solid var(--line); border-radius: 4px;
    padding: 12px; display: flex; flex-direction: column; gap: 8px;
    position: relative; opacity: 0; transform: translateY(20px);
    transition: all 0.7s var(--easeOut), box-shadow 0.4s var(--easeOut);
  }
  #s-research .ref-card.in { opacity: 1; transform: translateY(0); }
  #s-research .ref-card.protected { border-color: var(--amber); box-shadow: 0 0 28px rgba(232,168,51,0.25); }
  #s-research .ref-card .thumb {
    flex: 1; background: var(--paper); border-radius: 2px; overflow: hidden;
    display: flex; align-items: center; justify-content: center;
  }
  #s-research .ref-card .thumb img { max-width: 100%; max-height: 100%; object-fit: contain; }
  #s-research .ref-card .label { font-size: 10px; color: var(--text-soft); letter-spacing: 0.05em; }
  #s-research .ref-card .sha { font-family: ui-monospace, monospace; font-size: 9px; color: var(--text-dim); letter-spacing: 0.1em; }
  #s-research .ref-card .lock {
    position: absolute; top: 8px; right: 8px;
    background: var(--amber); color: var(--ink); font-size: 9px; font-weight: 700;
    padding: 2px 6px; border-radius: 2px; letter-spacing: 0.15em;
  }
  #s-research .summary {
    font-family: ui-monospace, monospace; font-size: 12px; letter-spacing: 0.18em; color: var(--text-soft);
    display: flex; gap: 24px; align-items: baseline;
  }
  #s-research .summary b { color: var(--amber); }
  #s-research .summary .num { color: var(--paper); font-size: 18px; font-family: inherit; }

  /* --- SCENE: SYSTEM ------------------------------------------------- */
  #s-system .inner { gap: 32px; max-width: 1280px; }
  #s-system .cards {
    display: grid; grid-template-columns: 1fr 1fr; gap: 20px; width: 100%;
  }
  #s-system .card {
    background: var(--bg2); border: 1px solid var(--line); border-radius: 4px;
    padding: 24px 28px; opacity: 0; transform: translateY(14px);
    transition: all 0.7s var(--easeOut);
  }
  #s-system .card.in { opacity: 1; transform: translateY(0); }
  #s-system .card h3 {
    margin: 0 0 14px; font-family: ui-monospace, monospace;
    font-size: 11px; letter-spacing: 0.25em; color: var(--amber); text-transform: uppercase;
  }
  #s-system .palette-row { display: flex; gap: 10px; flex-wrap: wrap; }
  #s-system .swatch { display: flex; flex-direction: column; gap: 4px; min-width: 90px; }
  #s-system .swatch .chip { width: 100%; height: 56px; border-radius: 2px; border: 1px solid var(--line); }
  #s-system .swatch .name { font-size: 10px; color: var(--text-soft); letter-spacing: 0.05em; }
  #s-system .swatch .hex { font-family: ui-monospace, monospace; font-size: 10px; color: var(--text-dim); letter-spacing: 0.08em; }
  #s-system .lockup-display {
    font-family: "Source Han Serif SC", "Songti SC", serif;
    font-size: 32px; color: var(--paper); letter-spacing: 0.04em; margin-bottom: 8px;
  }
  #s-system .lockup-en {
    font-family: "Inter", system-ui; font-size: 12px; color: var(--text-soft);
    letter-spacing: 0.35em; text-transform: uppercase;
  }
  #s-system .motif-name {
    font-family: "Source Han Sans CN", system-ui; font-size: 20px; color: var(--paper);
  }
  #s-system .motif-desc {
    font-size: 11px; color: var(--text-dim); line-height: 1.6; margin-top: 8px;
  }
  #s-system .tones { display: flex; flex-wrap: wrap; gap: 8px; }
  #s-system .tone {
    font-size: 11px; font-family: ui-monospace, monospace; letter-spacing: 0.1em;
    padding: 4px 10px; border: 1px solid var(--line-strong); border-radius: 999px;
    color: var(--text-soft);
  }

  /* --- SCENE: DESIGN (×9) -------------------------------------------- */
  .scene-design { padding: 88px 64px 110px; }
  .scene-design .inner { width: 100%; height: 100%; gap: 18px; flex-direction: row; align-items: stretch; }
  .design-main {
    flex: 1; min-width: 0; display: flex; align-items: center; justify-content: center;
    position: relative;
  }
  .design-frame {
    position: relative; max-width: 100%; max-height: 100%;
    display: flex; align-items: center; justify-content: center;
  }
  .design-frame img {
    display: block;
    max-width: min(82vw, 1280px); max-height: 78vh;
    width: auto; height: auto;
    object-fit: contain;
    border: 1px solid var(--line-strong);
    box-shadow: 0 30px 80px rgba(0,0,0,0.6), 0 0 0 1px rgba(255,255,255,0.04) inset;
    background: var(--bg2);
    transition: transform 4.5s linear, opacity 0.7s var(--easeOut);
    transform: scale(1);
  }
  .scene-design.active .design-frame img { transform: scale(1.018); }
  .design-id-chyron {
    position: absolute; top: 12px; left: 14px;
    font-family: ui-monospace, monospace; font-size: 10px; letter-spacing: 0.22em;
    color: var(--amber); background: rgba(5,6,16,0.75);
    border: 1px solid var(--line-strong); padding: 4px 10px; border-radius: 2px;
    backdrop-filter: blur(4px);
  }
  .design-tool-chyron {
    position: absolute; top: 12px; right: 14px;
    font-family: ui-monospace, monospace; font-size: 10px; letter-spacing: 0.15em;
    background: rgba(5,6,16,0.75); padding: 4px 10px; border-radius: 2px;
    border: 1px solid var(--line-strong); backdrop-filter: blur(4px);
    display: flex; gap: 6px; align-items: center;
  }
  .design-tool-chyron.edit { color: var(--paper); border-color: var(--brand-soft); }
  .design-tool-chyron.gen  { color: var(--paper); border-color: var(--amber); }

  .design-side {
    width: 320px; flex-shrink: 0; display: flex; flex-direction: column; gap: 18px;
    padding-top: 8px;
  }
  .design-side .index-card {
    background: var(--bg2); border: 1px solid var(--line); border-radius: 4px;
    padding: 16px 18px;
  }
  .design-side .index-card .num {
    font-family: ui-monospace, monospace; font-size: 12px; letter-spacing: 0.2em;
    color: var(--amber); margin-bottom: 6px;
  }
  .design-side .index-card .title {
    font-family: "Source Han Sans CN", system-ui; font-size: 18px; color: var(--paper);
    letter-spacing: 0.02em; line-height: 1.4; margin-bottom: 8px;
  }
  .design-side .index-card .meta {
    font-family: ui-monospace, monospace; font-size: 10px; letter-spacing: 0.15em;
    color: var(--text-dim); margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--line);
  }
  .design-side .index-card .meta b { color: var(--text-soft); }
  .design-side .purpose {
    font-size: 12px; color: var(--text-soft); line-height: 1.7;
    font-family: "Source Han Sans CN", system-ui;
  }
  .design-side .ref-block {
    background: var(--bg2); border: 1px solid var(--line); border-radius: 4px;
    padding: 14px 16px;
  }
  .design-side .ref-block h4 {
    margin: 0 0 12px; font-family: ui-monospace, monospace; font-size: 10px;
    letter-spacing: 0.25em; color: var(--amber); text-transform: uppercase;
  }
  .design-side .ref-row {
    display: flex; gap: 10px; flex-wrap: wrap;
  }
  .design-side .ref-item { display: flex; flex-direction: column; gap: 4px; max-width: 120px; }
  .design-side .ref-item .ref-thumb {
    width: 100%; height: 70px; background: var(--paper); border: 1px solid var(--line); border-radius: 2px;
    overflow: hidden; display: flex; align-items: center; justify-content: center;
    position: relative;
  }
  .design-side .ref-item.protected .ref-thumb { border-color: var(--amber); box-shadow: 0 0 14px rgba(232,168,51,0.25); }
  .design-side .ref-item .ref-thumb img { max-width: 100%; max-height: 100%; object-fit: contain; }
  .design-side .ref-item .ref-name { font-size: 9px; color: var(--text-soft); letter-spacing: 0.05em; }
  .design-side .ref-item .ref-sha { font-family: ui-monospace, monospace; font-size: 8px; color: var(--text-dim); letter-spacing: 0.05em; }
  .design-side .ref-item.protected .ref-name { color: var(--amber); }

  .design-bottom-rule {
    position: absolute; bottom: 0; left: 0; right: 0;
    height: 2px; background: linear-gradient(90deg, transparent, var(--amber), transparent);
    transform: scaleX(0); transform-origin: left center;
    transition: transform 4.5s linear;
    opacity: 0.6;
  }
  .scene-design.active .design-bottom-rule { transform: scaleX(1); }

  /* --- SCENE: CRITIC ------------------------------------------------- */
  #s-critic .inner { gap: 28px; }
  #s-critic .radar-wrap { position: relative; width: 460px; height: 460px; }
  #s-critic svg.radar { width: 100%; height: 100%; }
  .r-ring { fill: none; stroke: var(--line); stroke-width: 0.5; stroke-dasharray: 2 4; }
  .r-axis { stroke: var(--line); stroke-width: 0.6; }
  .r-thresh { fill: none; stroke: var(--amber); stroke-width: 1; stroke-dasharray: 4 4; opacity: 0.5; }
  .r-poly {
    fill: var(--brand); fill-opacity: 0.25; stroke: var(--brand-soft); stroke-width: 1.5;
    transition: all 0.8s var(--easeOut);
    filter: drop-shadow(0 0 8px rgba(31,96,201,0.4));
  }
  .r-vertex { fill: var(--amber); transition: all 0.8s var(--easeOut); }
  .r-label {
    font-family: ui-monospace, monospace; font-size: 9px; letter-spacing: 0.1em;
    fill: var(--text-soft); text-anchor: middle;
  }
  .r-value {
    font-family: ui-monospace, monospace; font-size: 9px; font-weight: 700;
    fill: var(--paper); text-anchor: middle;
  }
  #s-critic .verdict-stamp {
    margin-top: 12px;
    font-family: ui-monospace, monospace; font-size: 11px; letter-spacing: 0.4em;
    padding: 8px 20px; border: 1px solid var(--amber); color: var(--amber);
    border-radius: 999px; background: rgba(232,168,51,0.06);
    box-shadow: 0 0 32px rgba(232,168,51,0.15);
    opacity: 0; transform: scale(0.9);
    transition: all 0.8s var(--easeOut);
  }
  #s-critic .verdict-stamp.in { opacity: 1; transform: scale(1); }

  /* --- SCENE: DELIVERY ----------------------------------------------- */
  #s-delivery .inner { gap: 22px; max-width: 1400px; }
  #s-delivery h2 {
    margin: 0; font-family: "Source Han Sans CN", system-ui; font-weight: 600;
    font-size: 22px; color: var(--paper); letter-spacing: 0.06em;
  }
  #s-delivery .mosaic {
    display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px;
    width: 100%; max-width: 1400px;
  }
  #s-delivery .mosaic .cell {
    position: relative; aspect-ratio: 1 / 1; background: var(--bg2);
    border: 1px solid var(--line-strong); border-radius: 3px; overflow: hidden;
    opacity: 0; transform: scale(0.85);
    transition: all 0.7s var(--easeOut);
    display: flex; align-items: center; justify-content: center;
  }
  #s-delivery .mosaic .cell.in { opacity: 1; transform: scale(1); }
  #s-delivery .mosaic .cell img {
    max-width: 100%; max-height: 100%; object-fit: contain;
  }
  #s-delivery .mosaic .cell .pass {
    position: absolute; top: 8px; right: 8px;
    background: var(--amber); color: var(--ink); font-size: 10px;
    width: 18px; height: 18px; border-radius: 50%;
    display: flex; align-items: center; justify-content: center; font-weight: 700;
    transform: scale(0); transition: transform 0.4s var(--easeOut);
  }
  #s-delivery .mosaic .cell.in .pass { transform: scale(1); }
  #s-delivery .stats {
    display: flex; gap: 56px; justify-content: center; align-items: baseline;
    font-family: ui-monospace, monospace; font-size: 11px; letter-spacing: 0.2em;
    color: var(--text-dim); text-transform: uppercase;
  }
  #s-delivery .stats .num {
    color: var(--amber); font-size: 26px; margin-right: 8px; font-weight: 600;
  }
  #s-delivery .sha-line {
    font-family: ui-monospace, monospace; font-size: 10px; letter-spacing: 0.1em;
    color: var(--text-dim); display: flex; gap: 10px; align-items: center;
  }
  #s-delivery .sha-line .label { color: var(--amber); }
  #s-delivery .sha-spinner { color: var(--text-soft); }
  #s-delivery .sha-spinner .char { display: inline-block; }
  #s-delivery .sha-spinner .char.locked { color: var(--amber); }

  /* --- SCENE: CREDITS ------------------------------------------------ */
  #s-credits .inner { gap: 24px; text-align: center; }
  #s-credits .final-lockup {
    font-family: "Source Han Serif SC", "Songti SC", serif;
    font-size: 84px; font-weight: 600; color: var(--paper); letter-spacing: 0.1em;
    line-height: 1;
  }
  #s-credits .final-en {
    font-family: "Inter", system-ui; font-size: 14px;
    letter-spacing: 0.5em; text-transform: uppercase; color: var(--text-soft);
  }
  #s-credits .rule { width: 480px; height: 1px; background: var(--amber); box-shadow: 0 0 8px rgba(232,168,51,0.5); }
  #s-credits .end-stats {
    font-family: ui-monospace, monospace; font-size: 11px; letter-spacing: 0.25em;
    color: var(--text-dim); margin-top: 14px;
  }
  #s-credits .end-stats b { color: var(--amber); }
  #s-credits .signoff {
    margin-top: 28px;
    font-family: "Source Han Sans CN", system-ui;
    font-size: 13px; color: var(--text-soft); letter-spacing: 0.3em;
  }

  /* --- Transport / progress ---------------------------------------------- */
  .progress-rail {
    height: 2px; background: var(--line); position: relative;
    border-radius: 999px; overflow: visible; margin: 0 0 6px;
  }
  .progress-rail .fill { height: 100%; background: var(--amber); border-radius: 999px; width: 0%; transition: width 0.15s linear; }
  .progress-rail .marks { position: absolute; inset: 0; pointer-events: none; }
  .progress-rail .mark {
    position: absolute; top: -4px; width: 1px; height: 10px;
    background: var(--text-dim);
  }
  .progress-rail .mark .lbl {
    position: absolute; top: 12px; left: 50%; transform: translateX(-50%);
    font-family: ui-monospace, monospace; font-size: 8px; letter-spacing: 0.2em;
    color: var(--text-dim); white-space: nowrap;
  }
  .controls {
    display: flex; justify-content: space-between; align-items: center; gap: 12px;
    font-family: ui-monospace, monospace; font-size: 10px; letter-spacing: 0.15em;
    color: var(--text-dim);
  }
  .controls .left, .controls .right { display: flex; gap: 14px; align-items: center; }
  .controls button {
    background: transparent; color: var(--text-soft); border: 1px solid var(--line-strong);
    padding: 5px 12px; border-radius: 2px; cursor: pointer;
    font-family: inherit; font-size: 10px; letter-spacing: 0.2em;
    transition: all 0.2s var(--easeOut);
  }
  .controls button:hover { color: var(--amber); border-color: var(--amber); }
  .controls .time { color: var(--paper); }

  /* Idle hint */
  #hint {
    position: fixed; bottom: 80px; left: 50%; transform: translateX(-50%);
    font-family: ui-monospace, monospace; font-size: 10px; letter-spacing: 0.4em;
    color: var(--text-dim); pointer-events: none; z-index: 40;
    opacity: 0; animation: hintPulse 3s var(--easeInOut) 0.5s 1 forwards;
  }
  @keyframes hintPulse {
    0% { opacity: 0; } 30% { opacity: 1; } 70% { opacity: 1; } 100% { opacity: 0; }
  }
</style>
</head>
<body>

<header class="chrome top">
  <div class="sys-tag"><span class="dot"></span><span>AI · DESIGN · AGENT · HARNESS</span></div>
  <div class="act-tag"><b id="chr-act">ACT</b> <span id="chr-title">PRELUDE</span></div>
  <div class="sys-tag" style="text-align:right;"><span id="chr-run">RUN · …</span></div>
</header>

<main id="stage">

  <section class="scene" id="s-title">
    <div class="inner">
      <h1 class="sii-cjk">上海创智学院</h1>
      <div class="sii-en">Shanghai Innovation Institute</div>
      <div class="rule"></div>
      <div class="meta">AI DESIGN AGENT HARNESS · SYSTEM REPLAY · v1</div>
    </div>
  </section>

  <section class="scene" id="s-brief">
    <span class="act-label">ACT I · THE BRIEF</span>
    <div class="inner">
      <div class="quote" id="brief-quote">…</div>
      <div class="who">USER → DESIGN-PRIMARY · TASK 0</div>
    </div>
  </section>

  <section class="scene" id="s-agents">
    <span class="act-label">ACT I · THE TEAM</span>
    <div class="inner">
      <div class="topology-wrap">
        <svg class="topology" viewBox="0 0 780 460" preserveAspectRatio="xMidYMid meet">
          <defs>
            <filter id="agent-glow" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="3" result="blur"/>
              <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
            </filter>
          </defs>
          <g id="agent-edges"></g>
          <g id="agent-nodes"></g>
        </svg>
      </div>
      <div class="caption">Five agents · one shared <b>file blackboard</b> · one append-only <b>JSONL bus</b></div>
    </div>
  </section>

  <section class="scene" id="s-research">
    <span class="act-label">ACT II · RESEARCH</span>
    <div class="inner">
      <div class="ref-row" id="ref-row"></div>
      <div class="summary">
        <span><span class="num" id="ref-count">0</span> <b>ASSETS</b></span>
        <span><span class="num" id="ref-protected">0</span> <b>PROTECTED</b></span>
        <span><span class="num">0</span> <b>HALLUCINATIONS</b></span>
      </div>
    </div>
  </section>

  <section class="scene" id="s-system">
    <span class="act-label">ACT III · DESIGN SYSTEM</span>
    <div class="inner">
      <div class="cards">
        <div class="card" id="card-palette">
          <h3>PALETTE · 7 TOKENS</h3>
          <div class="palette-row" id="palette-row"></div>
        </div>
        <div class="card" id="card-lockup">
          <h3>LOCKUP</h3>
          <div class="lockup-display" id="lockup-zh"></div>
          <div class="lockup-en" id="lockup-en"></div>
        </div>
        <div class="card" id="card-motif">
          <h3>MOTIF</h3>
          <div class="motif-name" id="motif-name"></div>
          <div class="motif-desc" id="motif-desc"></div>
        </div>
        <div class="card" id="card-voice">
          <h3>VOICE</h3>
          <div class="tones" id="tone-tags"></div>
        </div>
      </div>
    </div>
  </section>

  <!-- Design scenes injected by JS -->

  <section class="scene" id="s-critic">
    <span class="act-label">ACT V · CRITIC</span>
    <div class="inner">
      <div class="radar-wrap">
        <svg class="radar" viewBox="0 0 460 460" preserveAspectRatio="xMidYMid meet">
          <g id="radar-rings"></g>
          <g id="radar-axes"></g>
          <polygon class="r-thresh" id="r-thresh" points=""></polygon>
          <polygon class="r-poly" id="r-poly" points=""></polygon>
          <g id="radar-vertices"></g>
          <g id="radar-labels"></g>
          <g id="radar-values"></g>
        </svg>
      </div>
      <div class="verdict-stamp" id="verdict-stamp">VERDICT · LOCKING</div>
    </div>
  </section>

  <section class="scene" id="s-delivery">
    <span class="act-label">ACT VI · DELIVERY</span>
    <div class="inner">
      <div class="mosaic" id="delivery-mosaic"></div>
      <div class="stats">
        <span><span class="num" id="end-png">0</span>PNG</span>
        <span><span class="num" id="end-edit">0</span>GROUNDED</span>
        <span><span class="num" id="end-files">0</span>FILES</span>
      </div>
      <div class="sha-line">
        <span class="label">SHA-256 ·</span>
        <span class="sha-spinner" id="sha-spinner"></span>
      </div>
    </div>
  </section>

  <section class="scene" id="s-credits">
    <div class="inner">
      <div class="final-lockup">${escapeHtml(lockupZh)}</div>
      <div class="final-en">${escapeHtml(lockupEn)}</div>
      <div class="rule"></div>
      <div class="end-stats">DELIVERED BY · <b>5 AGENTS</b> · ${src.artifacts.length} DELIVERABLES · ${assets.length} REFERENCES · ${rubric.length}-DIMENSION RUBRIC · <b>${(data.verdict || "pass").toUpperCase()}</b></div>
      <div class="signoff">让 AI 像团队一样设计 · AI Design Agent Harness</div>
    </div>
  </section>
</main>

<footer class="chrome bottom">
  <div class="progress-rail">
    <div class="fill" id="prog-fill"></div>
    <div class="marks" id="prog-marks"></div>
  </div>
  <div class="controls">
    <div class="left">
      <button id="btn-play">PLAY</button>
      <button id="btn-restart">↻ RESTART</button>
      <span id="time-display" class="time">00:00 / 00:00</span>
    </div>
    <div class="right">
      <span id="scene-name">PRELUDE</span>
      <button id="btn-speed">1×</button>
    </div>
  </div>
</footer>

<div id="hint">PRESS SPACE TO PLAY · ARROW KEYS TO SEEK · R TO RESTART</div>

<script id="replay-data" type="application/json">${payload}</script>
<script>
(() => {
  const DATA = JSON.parse(document.getElementById("replay-data").textContent);

  // -- Hydrate static UI -------------------------------------------------
  document.getElementById("brief-quote").textContent = DATA.brief;
  document.getElementById("chr-run").textContent = "RUN · " + DATA.runId;
  document.getElementById("end-png").textContent = DATA.allArtifacts.length;
  document.getElementById("end-edit").textContent = DATA.allArtifacts.filter(a => a.tool === "image_edit").length;
  document.getElementById("end-files").textContent = DATA.pkg.files;

  // -- Agents topology ---------------------------------------------------
  const AGENTS = [
    { id: "primary",  label: "PRIMARY",  role: "ORCHESTRATOR", x: 390, y: 230, delay: 0 },
    { id: "research", label: "RESEARCH", role: "WEB + FETCH",  x: 150, y: 110, delay: 800 },
    { id: "planner",  label: "PLANNER",  role: "SYSTEM DESIGN", x: 630, y: 110, delay: 1400 },
    { id: "designer", label: "DESIGNER", role: "VISUAL · IMAGE_EDIT", x: 150, y: 350, delay: 2000 },
    { id: "critic",   label: "CRITIC",   role: "11-DIM · RUBRIC", x: 630, y: 350, delay: 2600 },
  ];
  const agentNodesG = document.getElementById("agent-nodes");
  const agentEdgesG = document.getElementById("agent-edges");
  for (const a of AGENTS) {
    if (a.id === "primary") continue;
    const e = svg("line", { x1: a.x, y1: a.y, x2: 390, y2: 230, class: "a-edge", "data-edge-for": a.id });
    agentEdgesG.appendChild(e);
  }
  for (const a of AGENTS) {
    const g = svg("g", { class: "a-node", "data-agent": a.id, transform: \`translate(\${a.x},\${a.y})\` });
    g.appendChild(svg("circle", { class: "halo", r: 24 }));
    g.appendChild(svg("circle", { class: "core", r: 18 }));
    const t1 = svg("text", { class: "name", y: 44 }); t1.textContent = a.label; g.appendChild(t1);
    const t2 = svg("text", { class: "role", y: 58 }); t2.textContent = a.role; g.appendChild(t2);
    agentNodesG.appendChild(g);
  }

  // -- Research thumbs ---------------------------------------------------
  const refRow = document.getElementById("ref-row");
  for (const r of DATA.assets) {
    const card = el("div", { class: "ref-card" + (r.protected ? " protected" : ""), "data-asset": r.id });
    if (r.protected) card.appendChild(el("div", { class: "lock" }, "PROTECTED"));
    const thumb = el("div", { class: "thumb" });
    thumb.appendChild(el("img", { src: r.file, alt: r.id, loading: "lazy" }));
    card.appendChild(thumb);
    card.appendChild(el("div", { class: "label" }, r.id));
    card.appendChild(el("div", { class: "sha" }, "sha · " + (r.sha || "—")));
    refRow.appendChild(card);
  }
  document.getElementById("ref-count").textContent = DATA.assets.length;
  document.getElementById("ref-protected").textContent = DATA.assets.filter(a => a.protected).length;

  // -- Design system cards ----------------------------------------------
  const palRow = document.getElementById("palette-row");
  for (const tok of DATA.tokens) {
    const s = el("div", { class: "swatch" });
    s.appendChild(el("div", { class: "chip", style: "background:" + tok.hex }));
    s.appendChild(el("div", { class: "name" }, tok.name));
    s.appendChild(el("div", { class: "hex" }, tok.hex.toUpperCase()));
    palRow.appendChild(s);
  }
  document.getElementById("lockup-zh").textContent = DATA.lockupZh;
  document.getElementById("lockup-en").textContent = DATA.lockupEn;
  document.getElementById("motif-name").textContent = DATA.motif || "—";
  document.getElementById("motif-desc").textContent = (DATA.motifDescription || "").slice(0, 220) + ((DATA.motifDescription || "").length > 220 ? "…" : "");
  const tones = document.getElementById("tone-tags");
  const toneList = (DATA.toneTags && DATA.toneTags.length) ? DATA.toneTags : ["academic","innovative","frontier","precise"];
  for (const t of toneList) tones.appendChild(el("div", { class: "tone" }, t));

  // -- Build the design scenes from curated list ------------------------
  const stage = document.getElementById("stage");
  const criticScene = document.getElementById("s-critic");
  const designScenes = [];
  DATA.curated.forEach((a, i) => {
    const scene = el("section", { class: "scene scene-design", id: "s-design-" + i });
    const label = el("span", { class: "act-label" }, "ACT IV · DESIGN " + String(i + 1).padStart(2,"0") + " OF " + String(DATA.curated.length).padStart(2,"0"));
    scene.appendChild(label);
    const inner = el("div", { class: "inner" });
    // Main image
    const main = el("div", { class: "design-main" });
    const frame = el("div", { class: "design-frame" });
    const img = el("img", { src: a.path, alt: a.id, loading: "lazy" });
    frame.appendChild(img);
    // Chyrons
    const idChy = el("div", { class: "design-id-chyron" }, a.id.toUpperCase());
    frame.appendChild(idChy);
    const toolChy = el("div", { class: "design-tool-chyron " + (a.tool === "image_edit" ? "edit" : "gen") });
    toolChy.appendChild(el("span", {}, a.tool === "image_edit" ? "◆ IMAGE_EDIT" : "◇ IMAGE_GENERATE"));
    if (a.size) toolChy.appendChild(el("span", { style: "color:var(--text-dim)" }, "· " + a.size));
    frame.appendChild(toolChy);
    const rule = el("div", { class: "design-bottom-rule" });
    frame.appendChild(rule);
    main.appendChild(frame);
    inner.appendChild(main);
    // Side
    const side = el("div", { class: "design-side" });
    const idx = el("div", { class: "index-card" });
    idx.appendChild(el("div", { class: "num" }, String(i+1).padStart(2,"0") + " / " + String(DATA.curated.length).padStart(2,"0")));
    idx.appendChild(el("div", { class: "title" }, a.id.replace(/^\\d+-/, "").replace(/-/g, " ")));
    const meta = el("div", { class: "meta" });
    meta.appendChild(el("span", {}, a.tool === "image_edit" ? "GROUNDED IN " : "PURE GENERATION"));
    if (a.refs && a.refs.length) {
      const refNames = a.refs.map(r => r.id).join(" + ");
      meta.appendChild(el("b", {}, refNames.length > 28 ? refNames.slice(0,26)+"…" : refNames));
    }
    idx.appendChild(meta);
    side.appendChild(idx);
    if (a.purpose) {
      side.appendChild(el("div", { class: "purpose" }, a.purpose));
    }
    if (a.refs && a.refs.length) {
      const refBlock = el("div", { class: "ref-block" });
      refBlock.appendChild(el("h4", {}, "REFERENCES · " + a.refs.length));
      const refRow = el("div", { class: "ref-row" });
      for (const r of a.refs) {
        const item = el("div", { class: "ref-item" + (r.protected ? " protected" : "") });
        const t = el("div", { class: "ref-thumb" });
        t.appendChild(el("img", { src: r.file, alt: r.id, loading: "lazy" }));
        item.appendChild(t);
        item.appendChild(el("div", { class: "ref-name" }, r.id + (r.protected ? " · LOCK" : "")));
        item.appendChild(el("div", { class: "ref-sha" }, "sha · " + (r.sha || "—")));
        refRow.appendChild(item);
      }
      refBlock.appendChild(refRow);
      side.appendChild(refBlock);
    }
    inner.appendChild(side);
    scene.appendChild(inner);
    stage.insertBefore(scene, criticScene);
    designScenes.push(scene.id);
  });

  // -- Radar (Critic) ----------------------------------------------------
  const RADAR_CX = 230, RADAR_CY = 230, RADAR_R = 150;
  const ringsG = document.getElementById("radar-rings");
  const axesG = document.getElementById("radar-axes");
  const labelsG = document.getElementById("radar-labels");
  const valuesG = document.getElementById("radar-values");
  const vertsG = document.getElementById("radar-vertices");
  for (let k = 1; k <= 5; k++) {
    ringsG.appendChild(svg("circle", { class: "r-ring", cx: RADAR_CX, cy: RADAR_CY, r: (RADAR_R * k) / 5 }));
  }
  const rubricDims = DATA.rubric.map(r => r.dim);
  const rubricAngles = rubricDims.map((_, i) => (i / rubricDims.length) * Math.PI * 2 - Math.PI / 2);
  rubricDims.forEach((dim, i) => {
    const a = rubricAngles[i];
    const x = RADAR_CX + Math.cos(a) * RADAR_R;
    const y = RADAR_CY + Math.sin(a) * RADAR_R;
    axesG.appendChild(svg("line", { class: "r-axis", x1: RADAR_CX, y1: RADAR_CY, x2: x, y2: y }));
    const lx = RADAR_CX + Math.cos(a) * (RADAR_R + 22);
    const ly = RADAR_CY + Math.sin(a) * (RADAR_R + 22);
    const lbl = svg("text", { class: "r-label", x: lx, y: ly + 3 });
    const niceName = dim.replace(/_/g, " ").toUpperCase();
    lbl.textContent = niceName.length > 16 ? niceName.slice(0,14)+"…" : niceName;
    labelsG.appendChild(lbl);
    // value text closer in
    const vx = RADAR_CX + Math.cos(a) * (RADAR_R + 8);
    const vy = RADAR_CY + Math.sin(a) * (RADAR_R + 8);
    const valTxt = svg("text", { class: "r-value", x: vx, y: vy + 4, "data-dim": dim, opacity: 0 });
    valTxt.textContent = "";
    valuesG.appendChild(valTxt);
    vertsG.appendChild(svg("circle", { class: "r-vertex", r: 0, cx: RADAR_CX, cy: RADAR_CY, "data-dim": dim }));
  });
  // Threshold polygon (constant at 4)
  const threshPts = rubricDims.map((d, i) => {
    const a = rubricAngles[i];
    const thr = DATA.rubric[i].threshold;
    const r = (thr / 5) * RADAR_R;
    return (RADAR_CX + Math.cos(a) * r) + "," + (RADAR_CY + Math.sin(a) * r);
  }).join(" ");
  document.getElementById("r-thresh").setAttribute("points", threshPts);

  // -- Delivery mosaic ---------------------------------------------------
  const mosaic = document.getElementById("delivery-mosaic");
  // 4 cols, fit all artifacts
  for (const a of DATA.allArtifacts) {
    const cell = el("div", { class: "cell" });
    cell.appendChild(el("img", { src: a.path, alt: a.id, loading: "lazy" }));
    cell.appendChild(el("div", { class: "pass" }, "✓"));
    mosaic.appendChild(cell);
  }
  // SHA spinner
  const SHA = DATA.pkg.sha256 || "0000000000000000000000000000000000000000000000000000000000000000";
  const shaEl = document.getElementById("sha-spinner");
  shaEl.innerHTML = SHA.split("").map(() => '<span class="char">·</span>').join("");

  // =====================================================================
  // SCENE TIMELINE — deterministic, scene-driven, no chaos
  // =====================================================================
  const SCENES = [];
  function addScene(id, dur, act, title) {
    SCENES.push({ id, dur, act, title });
  }
  addScene("s-title",    5000, "PRELUDE", "上海创智学院");
  addScene("s-brief",    6000, "ACT I",   "THE BRIEF");
  addScene("s-agents",  10000, "ACT I",   "THE TEAM");
  addScene("s-research", 8000, "ACT II",  "RESEARCH");
  addScene("s-system",   8000, "ACT III", "DESIGN SYSTEM");
  for (let i = 0; i < designScenes.length; i++) {
    addScene(designScenes[i], 5200, "ACT IV", "DESIGN REVEAL " + String(i+1).padStart(2,"0"));
  }
  addScene("s-critic",   8000, "ACT V",   "CRITIC RUBRIC");
  addScene("s-delivery", 9000, "ACT VI",  "DELIVERY");
  addScene("s-credits",  7000, "EPILOGUE","SIGN-OFF");

  // Cumulative start times
  let acc = 0;
  for (const s of SCENES) { s.start = acc; acc += s.dur; }
  const TOTAL = acc;

  // Place chapter marks
  const marksEl = document.getElementById("prog-marks");
  const seenActs = new Set();
  for (const s of SCENES) {
    if (seenActs.has(s.act)) continue;
    seenActs.add(s.act);
    const pct = 100 * s.start / TOTAL;
    const m = document.createElement("div"); m.className = "mark"; m.style.left = pct + "%";
    const lbl = document.createElement("div"); lbl.className = "lbl"; lbl.textContent = s.act;
    m.appendChild(lbl);
    marksEl.appendChild(m);
  }

  // =====================================================================
  // Engine
  // =====================================================================
  let playing = false;
  let speed = 1;
  let t = 0;        // ms
  let last = 0;
  let activeSceneIdx = -1;
  let activeSceneId = null;

  const btnPlay = document.getElementById("btn-play");
  const btnRestart = document.getElementById("btn-restart");
  const btnSpeed = document.getElementById("btn-speed");
  const progFill = document.getElementById("prog-fill");
  const timeDisp = document.getElementById("time-display");
  const sceneNameEl = document.getElementById("scene-name");
  const chrAct = document.getElementById("chr-act");
  const chrTitle = document.getElementById("chr-title");

  function sceneForTime(t) {
    for (let i = SCENES.length - 1; i >= 0; i--) {
      if (t >= SCENES[i].start) return i;
    }
    return 0;
  }

  function activateScene(idx) {
    if (idx === activeSceneIdx) return;
    const prev = activeSceneIdx >= 0 ? SCENES[activeSceneIdx] : null;
    const next = SCENES[idx];
    if (prev) document.getElementById(prev.id)?.classList.remove("active");
    document.getElementById(next.id).classList.add("active");
    activeSceneIdx = idx;
    activeSceneId = next.id;
    chrAct.textContent = next.act;
    chrTitle.textContent = next.title;
    sceneNameEl.textContent = next.title;
    runSceneEnter(next.id, next);
  }

  // -- Per-scene enter animations ---------------------------------------
  function runSceneEnter(id, scene) {
    // reset & start
    if (id === "s-agents") {
      AGENTS.forEach(a => {
        const node = document.querySelector(\`.a-node[data-agent="\${a.id}"]\`);
        if (!node) return;
        node.classList.remove("in");
        setTimeout(() => node.classList.add("in"), a.delay);
      });
      AGENTS.forEach(a => {
        if (a.id === "primary") return;
        const edge = document.querySelector(\`.a-edge[data-edge-for="\${a.id}"]\`);
        if (!edge) return;
        edge.classList.remove("in");
        setTimeout(() => edge.classList.add("in"), a.delay + 400);
      });
    } else if (id === "s-research") {
      const cards = document.querySelectorAll("#ref-row .ref-card");
      cards.forEach((c, i) => {
        c.classList.remove("in");
        setTimeout(() => c.classList.add("in"), 200 + i * 220);
      });
    } else if (id === "s-system") {
      const cards = document.querySelectorAll("#s-system .card");
      cards.forEach((c, i) => {
        c.classList.remove("in");
        setTimeout(() => c.classList.add("in"), 200 + i * 240);
      });
    } else if (id === "s-critic") {
      // Animate radar fill
      const verts = document.querySelectorAll("#radar-vertices .r-vertex");
      const vals = document.querySelectorAll("#radar-values text");
      verts.forEach((v, i) => v.setAttribute("r", 0));
      document.getElementById("r-poly").setAttribute("points", "");
      document.getElementById("verdict-stamp").classList.remove("in");
      const pts = [];
      DATA.rubric.forEach((row, i) => {
        const a = (i / DATA.rubric.length) * Math.PI * 2 - Math.PI / 2;
        setTimeout(() => {
          const r = (row.score / 5) * RADAR_R;
          const x = RADAR_CX + Math.cos(a) * r;
          const y = RADAR_CY + Math.sin(a) * r;
          pts[i] = x + "," + y;
          const v = verts[i];
          v.setAttribute("cx", x); v.setAttribute("cy", y); v.setAttribute("r", 4);
          vals[i].textContent = row.score.toFixed(0);
          vals[i].setAttribute("opacity", 1);
          // Build polygon incrementally
          const allPts = pts.filter(p => p !== undefined);
          document.getElementById("r-poly").setAttribute("points", allPts.join(" "));
        }, 400 + i * 320);
      });
      setTimeout(() => {
        const stamp = document.getElementById("verdict-stamp");
        stamp.textContent = "VERDICT · " + (DATA.verdict || "pass").toUpperCase();
        stamp.classList.add("in");
      }, 400 + DATA.rubric.length * 320 + 400);
    } else if (id === "s-delivery") {
      const cells = document.querySelectorAll("#delivery-mosaic .cell");
      cells.forEach((c, i) => {
        c.classList.remove("in");
        setTimeout(() => c.classList.add("in"), 200 + i * 150);
      });
      // SHA reel
      const chars = document.querySelectorAll("#sha-spinner .char");
      chars.forEach(c => { c.classList.remove("locked"); c.textContent = "·"; });
      const hex = "0123456789abcdef";
      let locked = 0;
      const spinInterval = setInterval(() => {
        chars.forEach((c, i) => {
          if (c.classList.contains("locked")) return;
          c.textContent = hex[Math.floor(Math.random() * 16)];
        });
        if (locked < SHA.length) {
          chars[locked].classList.add("locked");
          chars[locked].textContent = SHA[locked];
          locked++;
        } else {
          clearInterval(spinInterval);
        }
      }, 50);
      // Save handle on scene for cleanup
      scene._spin = spinInterval;
    }
  }

  // -- Loop --------------------------------------------------------------
  function tick(now) {
    if (!playing) return;
    const dt = (now - last) * speed;
    last = now;
    t += dt;
    if (t >= TOTAL) {
      t = TOTAL;
      playing = false;
      btnPlay.textContent = "↻ REPLAY";
    }
    const idx = sceneForTime(t);
    activateScene(idx);
    updateChrome();
    if (playing) requestAnimationFrame(tick);
  }
  function updateChrome() {
    const pct = 100 * t / TOTAL;
    progFill.style.width = pct + "%";
    timeDisp.textContent = fmt(t) + " / " + fmt(TOTAL);
  }
  function setPlaying(p) {
    if (p && t >= TOTAL) { hardReset(); }
    playing = p;
    btnPlay.textContent = p ? "PAUSE" : (t >= TOTAL ? "↻ REPLAY" : "PLAY");
    if (p) { last = performance.now(); requestAnimationFrame(tick); }
  }
  function hardReset() {
    t = 0;
    activeSceneIdx = -1;
    SCENES.forEach(s => {
      const el = document.getElementById(s.id);
      if (el) el.classList.remove("active");
      if (s._spin) { clearInterval(s._spin); s._spin = null; }
    });
    // Reset misc state
    document.querySelectorAll(".a-node").forEach(n => n.classList.remove("in"));
    document.querySelectorAll(".a-edge").forEach(e => e.classList.remove("in"));
    document.querySelectorAll("#ref-row .ref-card").forEach(c => c.classList.remove("in"));
    document.querySelectorAll("#s-system .card").forEach(c => c.classList.remove("in"));
    document.querySelectorAll("#delivery-mosaic .cell").forEach(c => c.classList.remove("in"));
    document.getElementById("verdict-stamp").classList.remove("in");
    document.querySelectorAll("#radar-vertices .r-vertex").forEach(v => v.setAttribute("r", 0));
    document.querySelectorAll("#radar-values text").forEach(v => v.setAttribute("opacity", 0));
    document.getElementById("r-poly").setAttribute("points", "");
    document.querySelectorAll("#sha-spinner .char").forEach(c => { c.classList.remove("locked"); c.textContent = "·"; });
  }
  function seekTo(ms) {
    hardReset();
    t = Math.max(0, Math.min(TOTAL, ms));
    const idx = sceneForTime(t);
    activateScene(idx);
    updateChrome();
  }

  // -- Controls ----------------------------------------------------------
  btnPlay.addEventListener("click", () => setPlaying(!playing));
  btnRestart.addEventListener("click", () => { seekTo(0); setPlaying(true); });
  const SPEEDS = [1, 1.5, 2, 0.5];
  let speedIdx = 0;
  btnSpeed.addEventListener("click", () => {
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    speed = SPEEDS[speedIdx];
    btnSpeed.textContent = speed + "×";
  });
  document.querySelector(".progress-rail").addEventListener("click", (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const pct = (e.clientX - r.left) / r.width;
    seekTo(pct * TOTAL);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === " ") { e.preventDefault(); setPlaying(!playing); }
    else if (e.key === "ArrowRight") { seekTo(t + 5000); }
    else if (e.key === "ArrowLeft")  { seekTo(t - 5000); }
    else if (e.key === "r" || e.key === "R") { seekTo(0); setPlaying(true); }
  });

  // -- Initial state -----------------------------------------------------
  activateScene(0);
  updateChrome();
  timeDisp.textContent = "00:00 / " + fmt(TOTAL);
  // Auto-start after 1.5s grace so user can read the title
  setTimeout(() => setPlaying(true), 1500);

  // -- Utilities ---------------------------------------------------------
  function svg(tag, attrs) {
    const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function el(tag, attrs, text) {
    const e = document.createElement(tag);
    for (const k in (attrs || {})) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }
  function fmt(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60), sec = s % 60;
    return (m < 10 ? "0" : "") + m + ":" + (sec < 10 ? "0" : "") + sec;
  }
})();
</script>
</body>
</html>`
}

// ============================================================
// Public API
// ============================================================

export type BuildReplayResult = {
  path: string
  bytes: number
  duration: number
  curated: number
}

export async function buildReplayFor(
  runDir: string,
  opts: { quiet?: boolean } = {},
): Promise<BuildReplayResult> {
  const log = opts.quiet ? () => {} : (m: string) => console.log(m)
  const abs = path.resolve(runDir)
  if (!(await dirExists(abs))) {
    throw new Error(`[build_replay] not a directory: ${abs}`)
  }
  log(`[build_replay] reading sources from ${abs}`)
  const src = await readSources(abs, opts)
  const renderable = src.artifacts.filter((a) => !!a.resolvedPath)
  const curated = curateArtifacts(renderable, 9)
  const missing = src.artifacts.filter((a) => !a.resolvedPath).length
  const missingAssets = src.assets.filter((a) => !a.resolvedFile).length
  log(
    `[build_replay] brief="${src.brief.slice(0, 60)}…" bus=${src.bus.length} ` +
      `assets=${src.assets.length} (missing=${missingAssets}) ` +
      `artifacts=${src.artifacts.length} (missing=${missing}) ` +
      `curated=${curated.length} critique=${src.critique?.verdict ?? "—"}`,
  )
  const html = renderHTML(src)
  const outPath = path.join(abs, "replay.html")
  await fs.writeFile(outPath, html, "utf8")
  log(`[build_replay] wrote ${outPath} (${(html.length / 1024).toFixed(1)} KB)`)
  return { path: outPath, bytes: html.length, duration: 0, curated: curated.length }
}

// ============================================================
// CLI entry
// ============================================================

const isMain = (() => {
  try {
    const argv1 = process.argv[1] ?? ""
    return argv1.endsWith("build_replay.ts") || argv1.endsWith("build_replay.js")
  } catch {
    return false
  }
})()

if (isMain) {
  const runDir = process.argv[2]
  if (!runDir) {
    console.error(
      "Usage: tsx scripts/build_replay.ts <runDir>\n" +
        "  runDir = outputs/<runId>/final or any folder with the canonical layout",
    )
    process.exit(2)
  }
  buildReplayFor(runDir).catch((err: unknown) => {
    console.error("[build_replay] fatal:", err instanceof Error ? err.stack ?? err.message : err)
    process.exit(1)
  })
}
