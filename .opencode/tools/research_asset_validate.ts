/**
 * research_asset_validate — Post-pass scanner for the research asset library.
 *
 * Runs after Research has finished fetching assets, BEFORE it posts
 * `research_done`. Re-scans every entry in research/assets/manifest.json,
 * verifies the file is still on disk, recomputes SHA-256, re-reads pixel
 * dimensions, applies the same quality rules as research_asset_fetch, and
 * surfaces:
 *
 *   - missing or 0-byte files
 *   - SHA mismatches (manifest vs disk)
 *   - duplicate SHA across different ids
 *   - quality warnings (low-res, oversized, extreme aspect, etc.)
 *   - asset-count health (logo present, ≥ 1 protected, ≥ 4 distinct usable)
 *
 * Writes a structured `research/assets/validation.json` that Critic reads
 * when scoring `reference_grounding` and `research_compliance`. Returns a
 * compact summary so Research can decide whether to fetch more before
 * signing off.
 *
 * The tool does not modify the manifest; if Research wants to drop / replace
 * a flagged asset, it re-runs research_asset_fetch with the same id.
 */

import { tool } from "@opencode-ai/plugin"
import fs from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import {
  assessQuality,
  getSipsDimensions,
  type AssetEntry,
  type AssetKind,
} from "./research_asset_fetch.ts"


const ALLOWED_KINDS: AssetKind[] = ["logo", "campus", "application", "peer", "other"]

type Severity = "error" | "warning"

type Issue = {
  asset_id: string
  severity: Severity
  code: string
  detail: string
}

type Summary = {
  total_assets: number
  usable_assets: number
  flagged_assets: number
  missing_files: number
  sha_mismatches: number
  duplicates: number
  logo_count: number
  protected_count: number
  with_dimensions: number
  by_kind: Record<AssetKind, number>
}

type Validation = {
  runId: string
  validated_at: string
  manifest_path: string
  ready: boolean
  ready_reasons: string[]
  summary: Summary
  issues: Issue[]
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

export default tool({
  description:
    "Validate the research asset library before Research signs off. Re-scans " +
    "research/assets/manifest.json, recomputes SHA, re-reads dimensions, checks " +
    "for missing files, duplicates, and quality issues, and writes " +
    "research/assets/validation.json. Returns a compact summary including the " +
    "`ready` flag (true iff the library has ≥ 4 distinct usable assets, ≥ 1 logo " +
    "or protected reference, no errors).",
  args: {
    runId: tool.schema.string(),
    runDir: tool.schema
      .string()
      .describe(
        "Absolute path to the run directory (paths.runDir from run_init response). " +
        "The tool reads and writes to <runDir>/research/assets/.",
      ),
    minUsableAssets: tool.schema
      .number()
      .optional()
      .describe("Minimum count of distinct usable (no errors) assets for `ready: true`. Default 4."),
    requireLogo: tool.schema
      .boolean()
      .optional()
      .describe("If true (default), require at least one asset with kind=logo OR do_not_replace=true for ready=true."),
  },
  async execute(args) {
    const minUsable = Math.max(args.minUsableAssets ?? 4, 1)
    const requireLogo = args.requireLogo ?? true

    const assetsDir = path.join(args.runDir, "research", "assets")
    const manifestPath = path.join(assetsDir, "manifest.json")
    const issues: Issue[] = []

    let manifest: { runId: string; assets: AssetEntry[] }
    try {
      const raw = await fs.readFile(manifestPath, "utf8")
      manifest = JSON.parse(raw) as { runId: string; assets: AssetEntry[] }
      if (!Array.isArray(manifest.assets)) manifest.assets = []
    } catch (e) {
      throw new Error(
        `research_asset_validate: cannot read manifest at ${manifestPath}: ${(e as Error).message}. ` +
          `Has research_asset_fetch been called yet?`,
      )
    }

    const summary: Summary = {
      total_assets: manifest.assets.length,
      usable_assets: 0,
      flagged_assets: 0,
      missing_files: 0,
      sha_mismatches: 0,
      duplicates: 0,
      logo_count: 0,
      protected_count: 0,
      with_dimensions: 0,
      by_kind: { logo: 0, campus: 0, application: 0, peer: 0, other: 0 },
    }

    const seenSha = new Map<string, string>() // sha -> first id
    const usableIds = new Set<string>()

    for (const a of manifest.assets) {
      // Track kind tally even if kind is invalid; default to "other" for the
      // by_kind histogram so consumers can read it without re-parsing.
      const safeKind = ALLOWED_KINDS.includes(a.kind) ? a.kind : ("other" as AssetKind)
      summary.by_kind[safeKind]++
      if (safeKind === "logo") summary.logo_count++
      if (a.do_not_replace) summary.protected_count++

      let hardIssueOnThisAsset = false

      const file = path.join(assetsDir, a.file)
      if (!(await fileExists(file))) {
        issues.push({
          asset_id: a.id,
          severity: "error",
          code: "missing_file",
          detail: `Manifest references ${a.file} but the file is missing on disk.`,
        })
        summary.missing_files++
        hardIssueOnThisAsset = true
      } else {
        const buf = await fs.readFile(file)
        if (buf.length === 0) {
          issues.push({
            asset_id: a.id,
            severity: "error",
            code: "zero_byte_file",
            detail: `${a.file} is 0 bytes on disk.`,
          })
          hardIssueOnThisAsset = true
        } else {
          // SHA check
          const sha = createHash("sha256").update(buf).digest("hex")
          if (a.sha256 && a.sha256 !== sha) {
            issues.push({
              asset_id: a.id,
              severity: "error",
              code: "sha_mismatch",
              detail: `Manifest sha256=${a.sha256.slice(0, 16)}… but file digests to ${sha.slice(0, 16)}…. The asset has been mutated since fetch.`,
            })
            summary.sha_mismatches++
            hardIssueOnThisAsset = true
          }
          // Dedup across ids
          const firstSeen = seenSha.get(sha)
          if (firstSeen && firstSeen !== a.id) {
            issues.push({
              asset_id: a.id,
              severity: "error",
              code: "duplicate_sha",
              detail: `Identical SHA-256 as asset "${firstSeen}". One of them should be removed.`,
            })
            summary.duplicates++
            hardIssueOnThisAsset = true
          } else if (!firstSeen) {
            seenSha.set(sha, a.id)
          }
          // Dimensions: prefer manifest, fall back to sips on disk.
          let width = a.width
          let height = a.height
          if (!(width && height)) {
            const dims = await getSipsDimensions(file)
            if (dims) {
              width = dims.width
              height = dims.height
            }
          }
          if (width && height) summary.with_dimensions++

          // Reapply quality rules so warnings stay in sync with current state.
          const quality = assessQuality({
            kind: safeKind,
            width,
            height,
            bytes: buf.length,
            url: a.source_url,
            convertedFrom: a.converted_from,
          })
          for (const code of quality.hardIssues) {
            issues.push({
              asset_id: a.id,
              severity: "error",
              code,
              detail: `Hard quality issue on existing manifest entry.`,
            })
            hardIssueOnThisAsset = true
          }
          for (const code of quality.warnings) {
            // Only re-emit warnings that aren't already encoded in the
            // existing quality_flags — keeps validation.json compact.
            const known = (a.quality_flags ?? []).includes(code)
            if (!known) {
              issues.push({
                asset_id: a.id,
                severity: "warning",
                code,
                detail: `New / refreshed quality warning during validation.`,
              })
            }
          }
          if ((a.quality_flags?.length ?? 0) > 0) {
            summary.flagged_assets++
          }
        }
      }

      if (!hardIssueOnThisAsset) {
        usableIds.add(a.id)
      }
    }

    summary.usable_assets = usableIds.size

    const readyReasons: string[] = []
    if (summary.usable_assets < minUsable) {
      readyReasons.push(
        `usable_assets=${summary.usable_assets} < minUsableAssets=${minUsable}`,
      )
    }
    if (requireLogo && summary.logo_count === 0 && summary.protected_count === 0) {
      readyReasons.push(
        `no logo or protected reference asset present (require at least one with kind=logo OR do_not_replace=true)`,
      )
    }
    const hasErrors = issues.some((i) => i.severity === "error")
    if (hasErrors) {
      readyReasons.push(`${issues.filter((i) => i.severity === "error").length} error-severity issue(s) present`)
    }
    const ready = readyReasons.length === 0

    const validation: Validation = {
      runId: args.runId,
      validated_at: new Date().toISOString(),
      manifest_path: manifestPath,
      ready,
      ready_reasons: readyReasons,
      summary,
      issues,
    }

    const outPath = path.join(assetsDir, "validation.json")
    await fs.writeFile(outPath, JSON.stringify(validation, null, 2), "utf8")

    return JSON.stringify(
      {
        ok: true,
        runId: args.runId,
        validation_path: outPath,
        ready,
        ready_reasons: readyReasons,
        summary,
        issue_count: issues.length,
        errors: issues.filter((i) => i.severity === "error").length,
        warnings: issues.filter((i) => i.severity === "warning").length,
      },
      null,
      2,
    )
  },
})
