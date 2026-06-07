/**
 * research_fetch — Records a research evidence entry into research/evidence.json
 * and, optionally, caches the source page's text body under research/sources/.
 *
 * This is a thin, safe wrapper around the standard webfetch tool. Why?
 *  - Forces every fetched URL to be recorded with provenance (kind, retrieved_at).
 *  - Optionally caches the text body locally so Critic can verify cited facts
 *    without re-fetching (set `cacheText: true`).
 *  - Never downloads binary assets; binary references must go through
 *    `research_asset_fetch` instead.
 *
 * Designer / Critic must NOT call this. It is scoped to design-research.
 */

import { tool } from "@opencode-ai/plugin"
import fs from "node:fs/promises"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"

const ALLOWED_KINDS = ["homepage", "news", "gallery", "wiki", "blog", "social", "spec", "other"]

const CACHEABLE_PREFIXES = ["text/", "application/json", "application/xml", "application/ld+json"]
const MAX_CACHE_BYTES = 1 * 1024 * 1024 // 1 MB cap per cached body
const FETCH_TIMEOUT_MS = 30_000

async function fetchTextCapped(url: string): Promise<{
  status: number
  finalUrl: string
  contentType: string
  bytes: number
  text: string | null   // null if body was non-text or capped beyond limit
  truncated: boolean
}> {
  const ctrl = new AbortController()
  const handle = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "user-agent": "ai-design-harness/research-fetch (+https://opencode.ai)",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.7",
      },
      redirect: "follow",
    })
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase()
    const buf = Buffer.from(await res.arrayBuffer())
    const isText = CACHEABLE_PREFIXES.some((p) => contentType.startsWith(p)) || contentType.includes("html")
    let text: string | null = null
    let truncated = false
    if (isText) {
      if (buf.length > MAX_CACHE_BYTES) {
        text = buf.subarray(0, MAX_CACHE_BYTES).toString("utf8")
        truncated = true
      } else {
        text = buf.toString("utf8")
      }
    }
    return {
      status: res.status,
      finalUrl: res.url || url,
      contentType,
      bytes: buf.length,
      text,
      truncated,
    }
  } finally {
    clearTimeout(handle)
  }
}

export default tool({
  description:
    "Record a research evidence entry under research/evidence.json. Optionally " +
    "fetches the URL and caches its text body to research/sources/<id>.txt when " +
    "`cacheText: true`. Use this in addition to the standard webfetch tool to " +
    "keep a structured audit trail and let Critic verify cited facts.",
  args: {
    runId: tool.schema.string(),
    runDir: tool.schema
      .string()
      .describe(
        "Absolute path to the run directory (paths.runDir from run_init response). " +
        "The tool writes evidence.json and cached sources to <runDir>/research/.",
      ),
    title: tool.schema.string().describe("Source title"),
    url: tool.schema.string().describe("Canonical URL of the source"),
    kind: tool.schema
      .string()
      .describe(`One of: ${ALLOWED_KINDS.join(", ")}`),
    notes: tool.schema
      .string()
      .describe("Key facts and what this source implies for the design"),
    cacheText: tool.schema
      .boolean()
      .optional()
      .describe(
        "If true, fetch the URL and cache its text body (up to 1 MB) under " +
          "research/sources/<id>.txt. Records content_sha256, content_bytes, " +
          "status, content_type and final_url on the entry. Set true for the " +
          "highest-value pages (homepage, brand/VI page, primary news source).",
      ),
    implies_existing_asset: tool.schema
      .boolean()
      .optional()
      .describe("True if this source confirms an existing official identity asset (logo/wordmark/etc)"),
    asset_kind: tool.schema
      .string()
      .optional()
      .describe(
        "If implies_existing_asset, what kind of asset: logo | wordmark | color | typography | photo | slogan | other",
      ),
    asset_description: tool.schema
      .string()
      .optional()
      .describe("Plain-English description of the asset (DO NOT paste the asset itself)"),
    duplication_risk: tool.schema
      .string()
      .optional()
      .describe("high | medium | low — how risky it is for Designer to imitate"),
  },
  async execute(args) {
    if (!ALLOWED_KINDS.includes(args.kind)) {
      throw new Error(
        `research_fetch: invalid kind "${args.kind}". Must be one of ${ALLOWED_KINDS.join(", ")}`,
      )
    }
    const researchDir = path.join(args.runDir, "research")
    const file = path.join(researchDir, "evidence.json")
    await fs.mkdir(researchDir, { recursive: true })

    let current: {
      runId: string
      official_sources: Array<Record<string, unknown>>
      existing_brand_assets: Array<Record<string, unknown>>
      [k: string]: unknown
    } = {
      runId: args.runId,
      target: "",
      language: "zh",
      summary: "",
      official_sources: [],
      existing_brand_assets_found: false,
      existing_brand_assets: [],
      do_not_duplicate: [],
      safe_design_directions: [],
      competitor_or_peer_references: [],
      open_questions: [],
    }
    try {
      const raw = await fs.readFile(file, "utf8")
      current = { ...current, ...JSON.parse(raw) }
    } catch {
      // file may not exist yet; that's fine
    }

    const sourceId = randomUUID()
    const baseEntry: Record<string, unknown> = {
      id: sourceId,
      title: args.title,
      url: args.url,
      retrieved_at: new Date().toISOString(),
      kind: args.kind,
      notes: args.notes,
    }

    // Optional text-body cache.
    let cacheInfo: Record<string, unknown> = {}
    if (args.cacheText) {
      try {
        const fetched = await fetchTextCapped(args.url)
        const sourcesDir = path.join(researchDir, "sources")
        await fs.mkdir(sourcesDir, { recursive: true })
        cacheInfo = {
          status: fetched.status,
          final_url: fetched.finalUrl,
          content_type: fetched.contentType,
          content_bytes: fetched.bytes,
        }
        if (fetched.text !== null) {
          const cachePath = path.join(sourcesDir, `${sourceId}.txt`)
          await fs.writeFile(cachePath, fetched.text, "utf8")
          cacheInfo.cache_path = path.relative(
            args.runDir,
            cachePath,
          )
          cacheInfo.content_sha256 = createHash("sha256")
            .update(fetched.text)
            .digest("hex")
          if (fetched.truncated) cacheInfo.truncated = true
        } else {
          cacheInfo.cache_skipped = `non-text content-type "${fetched.contentType}"`
        }
      } catch (e) {
        // Don't fail the citation just because the body cache failed —
        // record the error and keep going.
        cacheInfo = { cache_error: (e as Error).message }
      }
    }

    current.official_sources.push({ ...baseEntry, ...cacheInfo })

    if (args.implies_existing_asset) {
      current.existing_brand_assets_found = true
      current.existing_brand_assets.push({
        kind: args.asset_kind ?? "other",
        evidence_url: args.url,
        description: args.asset_description ?? args.notes,
        duplication_risk: args.duplication_risk ?? "medium",
      })
    }

    await fs.writeFile(file, JSON.stringify(current, null, 2), "utf8")
    return JSON.stringify(
      {
        ok: true,
        file,
        source_id: sourceId,
        total_sources: current.official_sources.length,
        existing_brand_assets_found: current.existing_brand_assets_found,
        ...(args.cacheText ? { cache: cacheInfo } : {}),
      },
      null,
      2,
    )
  },
})
