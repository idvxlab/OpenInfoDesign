/**
 * artifact_lint — Validates the Designer's outputs for the PNG-set + gallery
 * shape used by the AI Design Harness.
 *
 * Checks performed
 * ----------------
 *  1. plan/deliverable_manifest.json exists, parses, has ≥ min_items entries,
 *     and every required entry has {id, file, kind}.
 *  2. Every required deliverable in the manifest exists on disk and is
 *     non-empty.
 *  3. artifacts/00-gallery.html exists, is well-formed, and embeds every
 *     required PNG (looked up by `<img src="generated-images/...">` or
 *     `<img src="edits/...">`, with the broad existing regex retained).
 *  4. artifacts/ contains ≥ 10 PNG files (sidecar `.json` excluded).
 *  5. No required PNG was synthesised over a `do_not_replace: true` reference
 *     asset (we look at sibling sidecars and at research/assets/manifest.json).
 *  6. JSON files parse; HTML files have a <title>; placeholder text is absent.
 *  7. artifact-manifest.json is a true superset of the deliverable manifest.
 *  8. SVG checks REMOVED — the new shape forbids SVG deliverables.
 */

import { tool } from "@opencode-ai/plugin"
import fs from "node:fs/promises"
import path from "node:path"

const PLACEHOLDER_PATTERNS = [
  /\blorem ipsum\b/i,
  /\bsample headline\b/i,
  /\bplaceholder\b/i,
  /\bTODO[:\s]/,
  /\bFIXME[:\s]/,
  /\bdolor sit amet\b/i,
]

type Report = {
  ok: boolean
  runId: string
  checked: string[]
  errors: Array<{ file: string; rule: string; detail: string }>
  warnings: Array<{ file: string; rule: string; detail: string }>
}

async function exists(p: string): Promise<boolean> {
  try {
    const s = await fs.stat(p)
    return s.size > 0
  } catch {
    return false
  }
}

async function readMaybe(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf8")
  } catch {
    return null
  }
}

function classify(file: string): "html" | "json" | "md" | "image" | "other" {
  const ext = path.extname(file).toLowerCase()
  if (ext === ".html" || ext === ".htm") return "html"
  if (ext === ".json") return "json"
  if (ext === ".md") return "md"
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) return "image"
  return "other"
}

function lintHtml(file: string, content: string, errs: Report["errors"], warns: Report["warnings"]) {
  if (!/<html[\s>]/i.test(content) && !/<!DOCTYPE/i.test(content)) {
    errs.push({ file, rule: "html.shell", detail: "Missing <html> or <!DOCTYPE>" })
  }
  if (!/<title>[^<]+<\/title>/i.test(content)) {
    errs.push({ file, rule: "html.title", detail: "Missing non-empty <title>" })
  }
  if (!/<body[\s>]/i.test(content)) {
    warns.push({ file, rule: "html.body", detail: "No <body> tag found" })
  }
  if (/src="https?:\/\//i.test(content) || /href="https?:\/\//i.test(content)) {
    warns.push({
      file,
      rule: "html.network",
      detail: "External http(s) reference: gallery must be self-contained with local PNGs",
    })
  }
  if (/<script[\s>]/i.test(content)) {
    warns.push({
      file,
      rule: "html.script",
      detail: "Gallery should be no-JS; consider removing <script> blocks",
    })
  }
}

function lintJson(file: string, content: string, errs: Report["errors"]) {
  try {
    JSON.parse(content)
  } catch (e) {
    errs.push({
      file,
      rule: "json.parse",
      detail: `JSON.parse failed: ${(e as Error).message}`,
    })
  }
}

function lintPlaceholders(file: string, content: string, errs: Report["errors"]) {
  for (const pat of PLACEHOLDER_PATTERNS) {
    if (pat.test(content)) {
      errs.push({
        file,
        rule: "content.placeholder",
        detail: `Detected placeholder text matching ${pat.toString()}`,
      })
    }
  }
}

async function listAllFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  async function walk(d: string) {
    let entries: import("node:fs").Dirent[]
    try {
      entries = await fs.readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        // `_revisions/` holds archived prior-round versions (see image_generate /
        // image_edit's archivePreviousIfExists). Those files are not part of the
        // live deliverable set; the PNG count and sidecar checks must ignore them
        // or every revision round would falsely double the PNG count.
        if (e.name === "_revisions") continue
        await walk(p)
      } else out.push(p)
    }
  }
  await walk(dir)
  return out
}

type ResearchAsset = {
  id: string
  file: string
  do_not_replace?: boolean
  allowed_for_edit?: boolean
}

type AssetIndex = {
  protectedIds: Set<string>
  editableIds: Set<string>
  totalAssets: number
}

async function loadAssetIndex(runDir: string): Promise<AssetIndex> {
  const protectedIds = new Set<string>()
  const editableIds = new Set<string>()
  let totalAssets = 0
  const manifestPath = path.join(runDir, "research", "assets", "manifest.json")
  const raw = await readMaybe(manifestPath)
  if (!raw) return { protectedIds, editableIds, totalAssets }
  try {
    const parsed = JSON.parse(raw) as { assets?: ResearchAsset[] }
    for (const a of parsed.assets ?? []) {
      totalAssets++
      if (a.do_not_replace) protectedIds.add(a.id)
      if (a.allowed_for_edit ?? true) editableIds.add(a.id)
    }
  } catch {
    // ignore — research/assets/manifest.json malformed will surface elsewhere
  }
  return { protectedIds, editableIds, totalAssets }
}

type PaletteToken = { name: string; hex: string; role: string }

type DesignSystem = {
  tokens: PaletteToken[]
  tokenByName: Map<string, PaletteToken>
  hexSet: Set<string>            // lowercase, with `#`
  primaryTokenName: string | null
  roleNames: Set<string>         // typography role keys
  motifName: string | null
  lockupStringZh: string | null
  lockupStringEn: string | null
  doNotUse: string[]
}

const HEX_RE = /#[0-9a-fA-F]{6}\b/g

// Validates and loads `plan/design_system.json`. Pushes hard errors when the
// file is missing or schema-invalid; pushes warnings for sub-optimal shapes.
// Returns null when the file is unusable (so downstream checks skip cleanly).
async function loadDesignSystem(
  runDir: string,
  errs: Report["errors"],
  warns: Report["warnings"],
): Promise<DesignSystem | null> {
  const dsPath = path.join(runDir, "plan", "design_system.json")
  const raw = await readMaybe(dsPath)
  if (!raw) {
    errs.push({
      file: dsPath,
      rule: "plan.design_system.missing",
      detail:
        "plan/design_system.json is missing. Planner must write the must-use contract " +
        "(palette tokens, typography roles, motif, voice, lockup) before DESIGN starts.",
    })
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    errs.push({
      file: dsPath,
      rule: "plan.design_system.invalid",
      detail: `JSON parse failed: ${(e as Error).message}`,
    })
    return null
  }
  const ds = parsed as {
    schema_version?: string
    palette?: { tokens?: Array<{ name?: unknown; hex?: unknown; role?: unknown }> }
    typography?: { roles?: Record<string, unknown> }
    motif_system?: { name?: unknown }
    voice?: { do_say?: unknown[]; do_not_say?: unknown[] }
    lockup?: { string_zh?: unknown; string_en?: unknown }
    grid?: Record<string, unknown>
    do_not_use?: unknown[]
  }
  let ok = true

  if (typeof ds.schema_version !== "string") {
    errs.push({
      file: dsPath,
      rule: "plan.design_system.schema",
      detail: "Missing top-level `schema_version` (SemVer string).",
    })
    ok = false
  }

  const rawTokens = ds.palette?.tokens
  const tokens: PaletteToken[] = []
  if (!Array.isArray(rawTokens) || rawTokens.length < 4) {
    errs.push({
      file: dsPath,
      rule: "plan.design_system.schema",
      detail: `palette.tokens must be an array with >= 4 entries; got ${
        Array.isArray(rawTokens) ? rawTokens.length : "non-array"
      }.`,
    })
    ok = false
  } else {
    for (const [i, t] of rawTokens.entries()) {
      if (
        typeof t.name !== "string" ||
        typeof t.hex !== "string" ||
        !/^#[0-9a-fA-F]{6}$/.test(t.hex) ||
        typeof t.role !== "string"
      ) {
        errs.push({
          file: dsPath,
          rule: "plan.design_system.schema",
          detail: `palette.tokens[${i}] must be { name: string, hex: '#RRGGBB', role: string }.`,
        })
        ok = false
        continue
      }
      tokens.push({ name: t.name, hex: t.hex.toLowerCase(), role: t.role })
    }
  }

  const roles = ds.typography?.roles
  if (!roles || typeof roles !== "object") {
    errs.push({
      file: dsPath,
      rule: "plan.design_system.schema",
      detail: "typography.roles must be an object containing at least `display`, `headline`, `body`.",
    })
    ok = false
  } else {
    for (const required of ["display", "headline", "body"]) {
      if (!(required in roles)) {
        errs.push({
          file: dsPath,
          rule: "plan.design_system.schema",
          detail: `typography.roles is missing required role '${required}'.`,
        })
        ok = false
      }
    }
  }

  if (typeof ds.motif_system?.name !== "string" || !ds.motif_system.name.trim()) {
    errs.push({
      file: dsPath,
      rule: "plan.design_system.schema",
      detail: "motif_system.name must be a non-empty string.",
    })
    ok = false
  }

  const ls = ds.lockup
  const lockupZh = typeof ls?.string_zh === "string" ? ls.string_zh : ""
  const lockupEn = typeof ls?.string_en === "string" ? ls.string_en : ""
  if (!lockupZh && !lockupEn) {
    errs.push({
      file: dsPath,
      rule: "plan.design_system.schema",
      detail: "lockup must define at least one of `string_zh` / `string_en`.",
    })
    ok = false
  }

  const doSay = Array.isArray(ds.voice?.do_say) ? ds.voice!.do_say! : []
  const doNotSay = Array.isArray(ds.voice?.do_not_say) ? ds.voice!.do_not_say! : []
  if (doSay.length < 2 || doNotSay.length < 2) {
    errs.push({
      file: dsPath,
      rule: "plan.design_system.schema",
      detail: `voice must include >= 2 do_say AND >= 2 do_not_say items; got ${doSay.length} / ${doNotSay.length}.`,
    })
    ok = false
  }

  const gridKeys = ds.grid ? Object.keys(ds.grid) : []
  if (gridKeys.length === 0) {
    warns.push({
      file: dsPath,
      rule: "plan.design_system.grid_empty",
      detail: "grid is empty; at least one of poster_1024x1792 / social_1024x1024 / banner_1792x1024 is recommended.",
    })
  }

  if (!ok) return null

  // Build indexes.
  const tokenByName = new Map<string, PaletteToken>()
  const hexSet = new Set<string>()
  for (const t of tokens) {
    tokenByName.set(t.name.toLowerCase(), t)
    hexSet.add(t.hex.toLowerCase())
  }
  const primary = tokens.find((t) => t.role === "primary") ?? tokens[0] ?? null
  const roleNames = new Set(Object.keys(roles as Record<string, unknown>))
  const doNotUseRaw = Array.isArray(ds.do_not_use) ? ds.do_not_use : []
  const doNotUse = doNotUseRaw.filter((s): s is string => typeof s === "string")

  report_checked_designSystem(dsPath)
  return {
    tokens,
    tokenByName,
    hexSet,
    primaryTokenName: primary ? primary.name : null,
    roleNames,
    motifName: typeof ds.motif_system?.name === "string" ? ds.motif_system.name : null,
    lockupStringZh: lockupZh || null,
    lockupStringEn: lockupEn || null,
    doNotUse,
  }
}

// Tiny module-level capture so loadDesignSystem can record the file it read
// into the per-call `checked` list without threading the whole report object
// through. Reset on every execute() call.
let _designSystemChecked: string | null = null
function report_checked_designSystem(p: string) {
  _designSystemChecked = p
}

export default tool({
  description:
    "Lint every artifact for a run. Verifies: plan/design_system.json exists & passes schema " +
    "(palette tokens, typography roles, motif, voice, lockup); plan/deliverable_manifest.json " +
    "exists & has ≥ min_items deliverables whose required_tokens reference real palette names " +
    "(min_items defaults to 10 for full-set runs; set lower for user-specified quantity runs " +
    "e.g. min_items=2 for a single-image run); " +
    "each required deliverable is on disk; artifacts/00-gallery.html exists and embeds every " +
    "required PNG; artifacts/ contains at least as many PNGs as declared required in the manifest; " +
    "no required PNG silently replaces a `do_not_replace` reference asset; and every required PNG " +
    "sidecar prompt cites the design system's tokens / roles / motif / lockup as required by the " +
    "deliverable manifest. Designer must call this before posting design_done.",
  args: {
    runId: tool.schema.string(),
    runDir: tool.schema
      .string()
      .describe(
        "Absolute path to the run directory (paths.runDir from run_init response). " +
        "The tool reads artifacts, plan manifests and research assets from this directory.",
      ),
  },
  async execute(args) {
    const runDir = args.runDir
    const artifactsDir = path.join(runDir, "artifacts")
    const planManifestPath = path.join(runDir, "plan", "deliverable_manifest.json")
    const artifactManifestPath = path.join(artifactsDir, "artifact-manifest.json")
    const galleryPath = path.join(artifactsDir, "00-gallery.html")

    const report: Report = {
      ok: true,
      runId: args.runId,
      checked: [],
      errors: [],
      warnings: [],
    }

    // 1. Plan deliverable manifest must exist.
    const planManifestRaw = await readMaybe(planManifestPath)
    if (!planManifestRaw) {
      report.errors.push({
        file: planManifestPath,
        rule: "plan.manifest.missing",
        detail: "plan/deliverable_manifest.json is missing",
      })
      report.ok = false
      return JSON.stringify(report, null, 2)
    }
    let planManifest: {
      deliverables?: Array<{
        id: string
        file: string
        kind?: string
        required?: boolean
        reference?: string
        required_tokens?: string[]
        required_roles?: string[]
      }>
      min_items?: number
      design_system_ref?: string
    }
    try {
      planManifest = JSON.parse(planManifestRaw)
    } catch (e) {
      report.errors.push({
        file: planManifestPath,
        rule: "plan.manifest.invalid",
        detail: `JSON parse failed: ${(e as Error).message}`,
      })
      report.ok = false
      return JSON.stringify(report, null, 2)
    }
    if (!Array.isArray(planManifest.deliverables) || planManifest.deliverables.length === 0) {
      report.errors.push({
        file: planManifestPath,
        rule: "plan.manifest.schema",
        detail:
          "Expected top-level 'deliverables' to be a non-empty array. " +
          "Got: " +
          JSON.stringify(Object.keys(planManifest)),
      })
      report.ok = false
      return JSON.stringify(report, null, 2)
    }
    const REQ_FLOOR = planManifest.min_items ?? 10
    if (planManifest.deliverables.length < REQ_FLOOR) {
      report.errors.push({
        file: planManifestPath,
        rule: "plan.manifest.too_few",
        detail: `deliverable_manifest.json has ${planManifest.deliverables.length} items; minimum is ${REQ_FLOOR}.`,
      })
      report.ok = false
    }
    for (const [i, d] of planManifest.deliverables.entries()) {
      if (typeof d.id !== "string" || typeof d.file !== "string") {
        report.errors.push({
          file: planManifestPath,
          rule: "plan.manifest.entry_shape",
          detail: `deliverables[${i}] missing 'id' or 'file'`,
        })
        report.ok = false
      }
    }

    // 1.5 Design system — load + schema-validate plan/design_system.json.
    // The file is the must-use contract for the whole run; Designer reads it
    // first, Critic grades system_consistency against it, and we cross-check
    // every required_tokens entry below.
    _designSystemChecked = null
    const designSystem = await loadDesignSystem(runDir, report.errors, report.warnings)
    if (_designSystemChecked) report.checked.push(_designSystemChecked)
    if (!designSystem) {
      // Schema errors already pushed by loadDesignSystem. Mark overall ok
      // false and continue; downstream PNG checks still run so Designer sees
      // all errors in one pass.
      report.ok = false
    }

    // 1.6 deliverable_manifest.required_tokens must reference token names that
    // exist in design_system.json::palette.tokens. Likewise required_roles
    // must exist in design_system.json::typography.roles.
    if (designSystem) {
      const knownTokens = new Set(
        designSystem.tokens.map((t) => t.name.toLowerCase()),
      )
      for (const [i, d] of planManifest.deliverables.entries()) {
        const dx = d as { required_tokens?: unknown; required_roles?: unknown; kind?: unknown }
        if (Array.isArray(dx.required_tokens)) {
          for (const tk of dx.required_tokens) {
            if (typeof tk !== "string") continue
            if (!knownTokens.has(tk.toLowerCase())) {
              report.errors.push({
                file: planManifestPath,
                rule: "plan.manifest.unknown_token",
                detail: `deliverables[${i}] ('${d.id}') lists required_tokens='${tk}' which is not present in design_system.json::palette.tokens.`,
              })
              report.ok = false
            }
          }
        } else if (dx.kind === "png" || (typeof d.file === "string" && d.file.endsWith(".png"))) {
          report.warnings.push({
            file: planManifestPath,
            rule: "plan.manifest.no_required_tokens",
            detail: `deliverables[${i}] ('${d.id}') is a PNG but has no required_tokens; Designer cannot anchor on the design system without it.`,
          })
        }
        if (Array.isArray(dx.required_roles)) {
          for (const role of dx.required_roles) {
            if (typeof role !== "string") continue
            if (!designSystem.roleNames.has(role)) {
              report.warnings.push({
                file: planManifestPath,
                rule: "plan.manifest.unknown_role",
                detail: `deliverables[${i}] ('${d.id}') lists required_roles='${role}' which is not present in design_system.json::typography.roles.`,
              })
            }
          }
        }
      }
    }

    // 2. Artifact manifest must exist and parse.
    let artifactManifestItems: Array<{ path: string; id?: string }> = []
    const artifactManifestRaw = await readMaybe(artifactManifestPath)
    if (!artifactManifestRaw) {
      report.errors.push({
        file: artifactManifestPath,
        rule: "artifact.manifest.missing",
        detail: "artifacts/artifact-manifest.json is missing",
      })
      report.ok = false
    } else {
      try {
        const am = JSON.parse(artifactManifestRaw) as {
          items?: Array<{ path: string; id?: string }>
        }
        report.checked.push(artifactManifestPath)
        if (!Array.isArray(am.items) || am.items.length === 0) {
          report.errors.push({
            file: artifactManifestPath,
            rule: "artifact.manifest.empty",
            detail: "items[] is missing or empty",
          })
          report.ok = false
        } else {
          artifactManifestItems = am.items
        }
      } catch (e) {
        report.errors.push({
          file: artifactManifestPath,
          rule: "artifact.manifest.invalid",
          detail: `JSON parse failed: ${(e as Error).message}`,
        })
        report.ok = false
      }
    }

    // 3. Every required deliverable must exist on disk.
    const artifactManifestPaths = new Set(
      artifactManifestItems
        .map((it) => (typeof it.path === "string" ? it.path.replace(/^\.\//, "") : ""))
        .filter(Boolean),
    )
    const requiredPngPaths: Array<{
      id: string
      rel: string
      absPath: string
      plannedMethod: string | null
      plannedReferenceAssetIds: string[]
      requiredTokens: string[]
      requiredRoles: string[]
    }> = []
    const { protectedIds: protectedAssetIds, editableIds: editableAssetIds } =
      await loadAssetIndex(runDir)

    for (const d of planManifest.deliverables) {
      if (d.required === false) continue
      const candidates = [
        path.join(runDir, d.file),
        path.join(artifactsDir, d.file),
        path.join(artifactsDir, path.basename(d.file)),
      ]
      let found: string | null = null
      for (const c of candidates) {
        if (await exists(c)) {
          found = c
          break
        }
      }
      if (!found) {
        report.errors.push({
          file: d.file,
          rule: "deliverable.missing",
          detail: `Required deliverable '${d.id}' not found at ${d.file}`,
        })
        report.ok = false
        continue
      }
      report.checked.push(found)

      // Verify the artifact manifest lists this deliverable (by path or by id).
      const normRel = path.relative(runDir, found).split(path.sep).join("/")
      const listedByPath = artifactManifestPaths.has(normRel) || artifactManifestPaths.has(d.file)
      const listedById = artifactManifestItems.some((it) => it.id === d.id)
      if (!listedByPath && !listedById) {
        report.warnings.push({
          file: artifactManifestPath,
          rule: "artifact.manifest.superset",
          detail: `artifact-manifest.json does not list required deliverable '${d.id}' (${d.file}).`,
        })
      }

      const content = (await readMaybe(found)) ?? ""
      const kind = classify(found)
      if (kind === "html") lintHtml(found, content, report.errors, report.warnings)
      if (kind === "json") lintJson(found, content, report.errors)
      if (kind === "md" || kind === "html") lintPlaceholders(found, content, report.errors)
      if (kind === "image" && path.extname(found).toLowerCase() === ".png") {
        const rel = path.relative(artifactsDir, found).split(path.sep).join("/")
        const dExt = d as {
          method?: string
          reference_asset_ids?: string[]
          required_tokens?: string[]
          required_roles?: string[]
        }
        requiredPngPaths.push({
          id: d.id,
          rel,
          absPath: found,
          plannedMethod: typeof dExt.method === "string" ? dExt.method : null,
          plannedReferenceAssetIds: Array.isArray(dExt.reference_asset_ids)
            ? dExt.reference_asset_ids.filter((s): s is string => typeof s === "string")
            : [],
          requiredTokens: Array.isArray(dExt.required_tokens)
            ? dExt.required_tokens.filter((s): s is string => typeof s === "string")
            : [],
          requiredRoles: Array.isArray(dExt.required_roles)
            ? dExt.required_roles.filter((s): s is string => typeof s === "string")
            : [],
        })
      }
    }

    // 4. Require ≥ N PNGs under artifacts/ (excluding sidecar .json files), where N
    //    equals the number of required PNG deliverables declared in the manifest.
    //    For a full set this is typically 10; for user-specified smaller runs it is
    //    whatever the manifest declares (min_items - 1 HTML entry, or at least 1).
    //    The check is intentionally driven by requiredPngPaths so that Planner's
    //    choice of min_items propagates here automatically.
    const allArtifactFiles = await listAllFiles(artifactsDir)
    const pngFiles = allArtifactFiles.filter(
      (f) => f.toLowerCase().endsWith(".png") && !f.toLowerCase().endsWith(".json"),
    )
    const minPngCount = Math.max(requiredPngPaths.length, 1)
    if (pngFiles.length < minPngCount) {
      report.errors.push({
        file: artifactsDir,
        rule: "png.count.too_few",
        detail: `Expected ≥ ${minPngCount} PNG file(s) under artifacts/ (matches required PNG deliverables in deliverable_manifest.json), found ${pngFiles.length}.`,
      })
      report.ok = false
    }

    // 5. Gallery HTML must exist, be well-formed and embed every required PNG.
    const galleryRaw = await readMaybe(galleryPath)
    if (!galleryRaw) {
      report.errors.push({
        file: galleryPath,
        rule: "gallery.missing",
        detail: "artifacts/00-gallery.html is missing — gallery is the only HTML deliverable",
      })
      report.ok = false
    } else {
      report.checked.push(galleryPath)
      lintHtml(galleryPath, galleryRaw, report.errors, report.warnings)
      lintPlaceholders(galleryPath, galleryRaw, report.errors)
      const imgRegex =
        /(?:src|srcset|xlink:href|href)\s*=\s*["']([^"']*(?:generated-images|edits)\/[A-Za-z0-9._\-\/]+)["']|url\(\s*["']?([^)"'\s]*(?:generated-images|edits)\/[A-Za-z0-9._\-\/]+)["']?\s*\)/g
      const embedded = new Set<string>()
      let m: RegExpExecArray | null
      while ((m = imgRegex.exec(galleryRaw)) !== null) {
        const ref = (m[1] || m[2] || "").replace(/^\.\//, "").trim()
        if (!ref) continue
        const refRel = ref.replace(/^artifacts\//, "")
        embedded.add(refRel)
        const abs = path.join(artifactsDir, refRel)
        if (!(await exists(abs))) {
          report.errors.push({
            file: galleryPath,
            rule: "gallery.reference_missing",
            detail: `Gallery references ${ref} but file does not exist at ${abs}`,
          })
          report.ok = false
        }
      }
      for (const need of requiredPngPaths) {
        if (!embedded.has(need.rel)) {
          report.errors.push({
            file: galleryPath,
            rule: "gallery.embed_required",
            detail: `Gallery does not embed required PNG '${need.id}' (${need.rel}).`,
          })
          report.ok = false
        }
      }
    }

    // 6. No required PNG may carry a `do_not_replace: true` sidecar claim
    //    AND no required PNG may have been synthesised when its id corresponds
    //    to a protected reference asset. Also computes:
    //      - `reference_grounding`: how many required PNGs have ≥ 1 reference
    //      - design-system citation signals (primary-token coverage, palette
    //        drift, motif usage, lockup drift, do-not-use violations).
    let groundedCount = 0
    let editedCount = 0
    let generatedCount = 0
    const protectedEdited = new Set<string>()
    let primaryTokenCitedCount = 0
    let motifUsageCount = 0
    let lockupStringDriftCount = 0
    let doNotUseViolationCount = 0
    const palette_drift_hexes = new Set<string>()
    for (const png of requiredPngPaths) {
      const sidecarPath = `${png.absPath}.json`
      const sidecarRaw = await readMaybe(sidecarPath)
      let sidecarTool: string | null = null
      let referenceCount = 0
      let referencedAssetIds: string[] = []
      let sidecarPrompt = ""
      if (sidecarRaw) {
        try {
          const sc = JSON.parse(sidecarRaw) as {
            do_not_replace?: boolean
            tool?: string
            prompt?: string
            references?: Array<{ path?: string; sha256?: string }>
          }
          sidecarTool = typeof sc.tool === "string" ? sc.tool : null
          sidecarPrompt = typeof sc.prompt === "string" ? sc.prompt : ""
          if (Array.isArray(sc.references)) {
            referenceCount = sc.references.length
            referencedAssetIds = sc.references
              .map((r) => (typeof r.path === "string" ? r.path : ""))
              .filter(Boolean)
              .map((p) => {
                // Map a reference path like ".../research/assets/official-logo.png"
                // back to the asset id ("official-logo").
                const base = path.basename(p)
                return base.replace(/\.(png|jpe?g|webp|gif)$/i, "")
              })
          }
          if (sc.do_not_replace === true) {
            report.errors.push({
              file: png.absPath,
              rule: "no_replacement.flagged_sidecar",
              detail: `Sidecar JSON for required PNG '${png.id}' claims do_not_replace=true; Designer must not generate / edit a replacement for a protected asset.`,
            })
            report.ok = false
          }
        } catch {
          // sidecar malformed — surface as warning
          report.warnings.push({
            file: sidecarPath,
            rule: "no_replacement.sidecar_invalid",
            detail: "Sidecar JSON next to a required PNG failed to parse.",
          })
        }
      } else {
        report.warnings.push({
          file: sidecarPath,
          rule: "sidecar.missing",
          detail: `No sidecar JSON next to required PNG '${png.id}'. Critic cannot verify reference grounding without it.`,
        })
      }

      // 6.1 Design-system citation scrape (when system loaded and prompt exists).
      // We look at the sidecar's verbatim prompt and check:
      //   - every required_tokens / required_roles for this PNG appears in the prompt
      //   - the primary palette token appears (counts toward coverage_pct)
      //   - any hex literal in the prompt that is NOT in design_system tokens
      //     gets counted as palette drift (one strike per unique unknown hex)
      //   - the motif_system.name appears (counts toward motif_usage)
      //   - the lockup string appears verbatim when expected
      //   - any do_not_use phrase appears (counts as violation)
      if (designSystem && sidecarPrompt) {
        const lc = sidecarPrompt.toLowerCase()

        // Required tokens / roles per-PNG presence.
        for (const tk of png.requiredTokens) {
          const token = designSystem.tokenByName.get(tk.toLowerCase())
          if (!token) continue // already flagged as plan.manifest.unknown_token
          const nameHit = lc.includes(tk.toLowerCase())
          const hexHit = lc.includes(token.hex.toLowerCase())
          if (!nameHit && !hexHit) {
            report.warnings.push({
              file: png.absPath,
              rule: "sidecar.token_citation",
              detail:
                `Sidecar prompt for '${png.id}' does not cite required token '${tk}' ` +
                `(hex ${token.hex}). Critic's system_consistency will penalize.`,
            })
          }
        }
        for (const role of png.requiredRoles) {
          if (!lc.includes(role.toLowerCase())) {
            report.warnings.push({
              file: png.absPath,
              rule: "sidecar.role_citation",
              detail:
                `Sidecar prompt for '${png.id}' does not name required typography role '${role}'.`,
            })
          }
        }

        // Primary-token coverage (hex OR name).
        if (designSystem.primaryTokenName) {
          const primary = designSystem.tokenByName.get(
            designSystem.primaryTokenName.toLowerCase(),
          )
          const hit =
            lc.includes(designSystem.primaryTokenName.toLowerCase()) ||
            (primary ? lc.includes(primary.hex.toLowerCase()) : false)
          if (hit) primaryTokenCitedCount++
        }

        // Palette drift: collect hex literals not in the token set.
        const matches = sidecarPrompt.match(HEX_RE) ?? []
        for (const hex of matches) {
          const norm = hex.toLowerCase()
          if (!designSystem.hexSet.has(norm)) palette_drift_hexes.add(norm)
        }

        // Motif usage. Match either the full motif name OR its leading
        // English/Latin segment (some motif names are bilingual, e.g.
        // "Frontier Signal Grid 前沿信号网格"; Designer often quotes only the
        // English half).
        if (designSystem.motifName) {
          const full = designSystem.motifName.toLowerCase()
          const englishPrefix = designSystem.motifName.match(/^[A-Za-z][\w\s\-]+/)?.[0]?.trim().toLowerCase() ?? ""
          if (
            lc.includes(full) ||
            (englishPrefix.length >= 5 && lc.includes(englishPrefix))
          ) {
            motifUsageCount++
          }
        }

        // Lockup string drift: when prompt mentions a lockup region, the
        // exact configured string should appear.
        if (/\blockup\b/i.test(sidecarPrompt)) {
          const zhOk = designSystem.lockupStringZh
            ? sidecarPrompt.includes(designSystem.lockupStringZh)
            : false
          const enOk = designSystem.lockupStringEn
            ? lc.includes(designSystem.lockupStringEn.toLowerCase())
            : false
          if (!zhOk && !enOk) {
            lockupStringDriftCount++
            report.warnings.push({
              file: png.absPath,
              rule: "sidecar.lockup_drift",
              detail:
                `Sidecar for '${png.id}' references a lockup but does not include the configured ` +
                `lockup string (zh='${designSystem.lockupStringZh ?? ""}', en='${designSystem.lockupStringEn ?? ""}').`,
            })
          }
        }

        // Do-not-use violations.
        //
        // Important: Designer's prompt template explicitly contains a
        // `DO NOT:` block where these phrases are CITED so the model knows
        // what to avoid. Counting those would invert the signal. We split the
        // prompt into lines and only flag a phrase when it appears on a line
        // that is NOT a negative-instruction line (lines starting with
        // `DO NOT`, `NEGATIVE`, `AVOID`, `NO ` or contained within a clearly
        // negative clause `do not ... <phrase>`).
        const NEG_LINE_RE = /^\s*(do not|do_not|don't|negative|avoid|no )\b/i
        const NEG_CLAUSE_RE = /\b(do not|don't|avoid|never|without|no )\s+[^\n.]{0,80}$/i
        const lines = sidecarPrompt.split(/\r?\n/)
        for (const phrase of designSystem.doNotUse) {
          if (!phrase || phrase.length < 4) continue
          const needle = phrase.toLowerCase()
          let foundOffending = false
          for (const line of lines) {
            const ll = line.toLowerCase()
            if (!ll.includes(needle)) continue
            if (NEG_LINE_RE.test(line)) continue // designer correctly listing it as a negative
            // also skip if the phrase is preceded on the SAME line by a
            // negative clause (covers inline `do not glow brain motifs`).
            const idx = ll.indexOf(needle)
            const before = ll.slice(0, idx)
            if (NEG_CLAUSE_RE.test(before + needle)) continue
            foundOffending = true
            break
          }
          if (foundOffending) {
            doNotUseViolationCount++
            report.warnings.push({
              file: png.absPath,
              rule: "sidecar.do_not_use",
              detail:
                `Sidecar for '${png.id}' includes design_system.do_not_use phrase '${phrase}' ` +
                `outside of a 'DO NOT:' / negative clause — Designer may be invoking the cliché rather than avoiding it.`,
            })
            break // count once per sidecar
          }
        }
      }

      // Cross-check the id against protected research asset ids.
      if (protectedAssetIds.has(png.id)) {
        report.errors.push({
          file: png.absPath,
          rule: "no_replacement.protected_id",
          detail: `Required PNG id '${png.id}' matches a protected research asset (do_not_replace=true). Designer must reference the original asset, not synthesise a replacement.`,
        })
        report.ok = false
      }

      if (referenceCount > 0) groundedCount++
      if (sidecarTool === "image_edit") editedCount++
      if (sidecarTool === "image_generate") generatedCount++

      // Sidecar tool ↔ plan method mismatch.
      if (sidecarTool && png.plannedMethod && png.plannedMethod !== "manual") {
        if (
          (png.plannedMethod === "image_edit" && sidecarTool !== "image_edit") ||
          (png.plannedMethod === "image_generate" && sidecarTool !== "image_generate")
        ) {
          report.warnings.push({
            file: png.absPath,
            rule: "sidecar.method_mismatch",
            detail: `Plan declared method='${png.plannedMethod}' for '${png.id}' but sidecar.tool='${sidecarTool}'. Designer should either honour the plan or post a plan_clarification.`,
          })
        }
      }

      // If the plan listed reference_asset_ids, the sidecar should mention at
      // least one of them. This is a strong signal that Designer routed the
      // deliverable through the correct reference image.
      if (png.plannedReferenceAssetIds.length > 0) {
        const matched = png.plannedReferenceAssetIds.some((rid) =>
          referencedAssetIds.includes(rid),
        )
        if (!matched) {
          report.warnings.push({
            file: png.absPath,
            rule: "reference.plan_ids_not_used",
            detail:
              `Plan listed reference_asset_ids=[${png.plannedReferenceAssetIds.join(", ")}] for '${png.id}' ` +
              `but sidecar references ${
                referencedAssetIds.length ? `[${referencedAssetIds.join(", ")}]` : "no assets"
              }.`,
          })
        }
      }

      // Track edits that grounded a `do_not_replace` asset so we can confirm
      // every protected asset was preserved at least once.
      if (sidecarTool === "image_edit") {
        for (const rid of referencedAssetIds) {
          if (protectedAssetIds.has(rid)) protectedEdited.add(rid)
        }
      }
    }

    // 6b. Reference-grounding signal: if the asset library has any
    // `allowed_for_edit` assets, Designer should have used at least one of
    // them. We surface a warning so Designer can self-correct before posting
    // design_done; Critic enforces the actual rubric.
    if (editableAssetIds.size > 0 && requiredPngPaths.length > 0) {
      if (editedCount === 0) {
        report.warnings.push({
          file: artifactsDir,
          rule: "reference.no_edits",
          detail:
            `${editableAssetIds.size} editable reference asset(s) exist in research/assets/manifest.json ` +
            `but 0 of ${requiredPngPaths.length} required PNGs used image_edit. ` +
            `Critic will mark reference_grounding low — prefer image_edit when an allowed_for_edit asset matches the deliverable.`,
        })
      } else if (groundedCount * 2 < requiredPngPaths.length) {
        report.warnings.push({
          file: artifactsDir,
          rule: "reference.weak_grounding",
          detail:
            `Only ${groundedCount} of ${requiredPngPaths.length} required PNGs cite a reference in their sidecar. ` +
            `Consider re-running more deliverables through image_edit with assets from research/assets/.`,
        })
      }
    }

    // 6c. Every protected asset (do_not_replace) ought to appear in at least
    // one edit sidecar — otherwise Designer effectively ignored it.
    for (const protectedId of protectedAssetIds) {
      if (!protectedEdited.has(protectedId)) {
        report.warnings.push({
          file: artifactsDir,
          rule: "reference.protected_unused",
          detail:
            `Protected research asset '${protectedId}' (do_not_replace=true) was never referenced by any image_edit sidecar. ` +
            `Designer should incorporate it via image_edit on at least one deliverable (e.g. logo-application poster).`,
        })
      }
    }

    // Expose the grounding + design-system stats on the report so callers /
    // Critic can read them. Critic's `system_consistency` score is computed
    // from the design-system signals; do not re-derive in prose.
    const N = requiredPngPaths.length
    const primary_token_coverage_pct =
      N === 0 ? 0 : Math.round((primaryTokenCitedCount / N) * 1000) / 1000
    ;(report as Report & { stats?: Record<string, number | string | null> }).stats = {
      required_png_count: N,
      grounded_png_count: groundedCount,
      edited_png_count: editedCount,
      generated_png_count: generatedCount,
      editable_asset_count: editableAssetIds.size,
      protected_asset_count: protectedAssetIds.size,
      protected_assets_edited: protectedEdited.size,
      design_system_loaded: designSystem ? 1 : 0,
      design_system_token_count: designSystem ? designSystem.tokens.length : 0,
      primary_token_name: designSystem?.primaryTokenName ?? null,
      primary_token_coverage_pct,
      palette_drift_count: palette_drift_hexes.size,
      motif_usage_count: motifUsageCount,
      lockup_string_drift_count: lockupStringDriftCount,
      do_not_use_violation_count: doNotUseViolationCount,
    }

    // 7. Surface dangling references that point at missing image files
    //    anywhere in artifacts/ (broad regex, both generated-images/ and edits/).
    const sourceFiles = allArtifactFiles.filter(
      (f) => f.endsWith(".html") || f.endsWith(".md") || f.endsWith(".css"),
    )
    const refRegex =
      /(?:src|srcset|xlink:href|href)\s*=\s*["']([^"']*(?:generated-images|edits)\/[A-Za-z0-9._\-\/]+)["']|url\(\s*["']?([^)"'\s]*(?:generated-images|edits)\/[A-Za-z0-9._\-\/]+)["']?\s*\)/g
    for (const file of sourceFiles) {
      const content = (await readMaybe(file)) ?? ""
      let mm: RegExpExecArray | null
      while ((mm = refRegex.exec(content)) !== null) {
        const ref = (mm[1] || mm[2] || "").replace(/^\.\//, "").trim()
        if (!ref) continue
        const refRel = ref.replace(/^artifacts\//, "")
        const abs = path.join(artifactsDir, refRel)
        if (!(await exists(abs))) {
          report.errors.push({
            file,
            rule: "reference.image_missing",
            detail: `References ${ref} but file does not exist at ${abs}`,
          })
          report.ok = false
        }
      }
    }

    if (report.errors.length > 0) report.ok = false
    return JSON.stringify(report, null, 2)
  },
})
