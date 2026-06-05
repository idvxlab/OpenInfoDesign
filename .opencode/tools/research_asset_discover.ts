/**
 * research_asset_discover — Given an HTML page URL, return a scored list of
 * candidate image URLs that Research should consider downloading via
 * research_asset_fetch.
 *
 * Why a dedicated tool?
 *   Real official sites (especially Chinese institutional sites) hide useful
 *   assets in places that are easy to miss by prompt alone:
 *     - <meta property="og:image">, <meta name="twitter:image">
 *     - <img data-src / data-original / data-lazy-src> (lazy loaders)
 *     - <img srcset> / <picture><source srcset>
 *     - inline style="background-image:url(...)"
 *     - <style> blocks with url(...)
 *     - same-origin .css files referenced from <link rel="stylesheet">
 *     - JSON-LD "image" properties
 *     - <link rel="icon"> / "apple-touch-icon"
 *
 *   This tool extracts every plausible candidate via regex (no cheerio, no
 *   DOM parser, no browser), resolves relative URLs, deduplicates, scores
 *   them by URL keyword + same-origin + candidate type, and returns the top
 *   N. Research then picks which ones to download.
 *
 *   The tool does NOT download anything itself. It is read-only on the
 *   filesystem (the only side-effect is logging — useful when debugging).
 *
 * Budget: up to 1 + maxCssFiles HTTP fetches per invocation (default 4).
 *   Each invocation should count against the 16-fetch Research budget.
 */

import { tool } from "@opencode-ai/plugin"

const ALLOWED_CANDIDATE_TYPES = [
  "og_image",
  "twitter_image",
  "img",
  "srcset",
  "icon",
  "css_background",
  "jsonld_image",
  "other",
] as const
type CandidateType = (typeof ALLOWED_CANDIDATE_TYPES)[number]

const SUGGESTED_KINDS = ["logo", "campus", "application", "peer", "other"] as const
type SuggestedKind = (typeof SUGGESTED_KINDS)[number]

type Candidate = {
  url: string
  candidate_type: CandidateType
  suggested_kind: SuggestedKind
  same_origin: boolean
  score: number
  reasons: string[]
}

const FETCH_TIMEOUT_MS = 20_000
const MAX_HTML_BYTES = 4 * 1024 * 1024     // 4 MB cap
const MAX_CSS_BYTES = 1 * 1024 * 1024      // 1 MB cap per CSS file

async function fetchText(url: string, byteCap: number): Promise<{ text: string; finalUrl: string }> {
  const ctrl = new AbortController()
  const handle = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "user-agent": "ai-design-harness/research-asset-discover (+https://opencode.ai)",
        // Hint Accept-Language for CJK sites; servers usually ignore but
        // it occasionally affects content negotiation.
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.7",
      },
      redirect: "follow",
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > byteCap) {
      // Truncate rather than reject — we only need text near the start
      // for meta/og parsing; CSS files are typically small anyway.
      return { text: buf.subarray(0, byteCap).toString("utf8"), finalUrl: res.url || url }
    }
    return { text: buf.toString("utf8"), finalUrl: res.url || url }
  } finally {
    clearTimeout(handle)
  }
}

function safeResolve(href: string, base: string): string | null {
  try {
    if (!href || href.startsWith("data:") || href.startsWith("javascript:") || href.startsWith("mailto:")) {
      return null
    }
    const u = new URL(href, base)
    if (u.protocol !== "http:" && u.protocol !== "https:") return null
    return u.toString()
  } catch {
    return null
  }
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

// Regex helpers. Tolerate malformed HTML (real institutional sites often
// have it) — these are forgiving best-effort extractors.

function extractMetaContent(html: string, attr: "property" | "name", value: string): string[] {
  // Tag must contain attr="value" AND content="...". Order is unpredictable.
  const re = /<meta\b[^>]*>/gi
  const out: string[] = []
  let m: RegExpExecArray | null
  const wantedAttrRe = new RegExp(`\\b${attr}\\s*=\\s*["']${value}["']`, "i")
  while ((m = re.exec(html)) !== null) {
    const tag = m[0]
    if (!wantedAttrRe.test(tag)) continue
    const c = /\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag)
    if (c) out.push(c[2] ?? c[3] ?? "")
  }
  return out
}

function extractLinkHrefs(html: string, relValues: string[]): string[] {
  const out: string[] = []
  const re = /<link\b[^>]*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const tag = m[0]
    const rel = /\brel\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag)
    if (!rel) continue
    const rv = (rel[2] ?? rel[3] ?? "").toLowerCase()
    const matched = relValues.some((r) => rv.split(/\s+/).includes(r))
    if (!matched) continue
    const href = /\bhref\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag)
    if (href) out.push(href[2] ?? href[3] ?? "")
  }
  return out
}

function extractImgs(html: string): Array<{ srcLike: string; tag: string }> {
  // Capture <img …>. Then per tag extract src + data-src + data-original +
  // data-lazy-src + srcset.
  const out: Array<{ srcLike: string; tag: string }> = []
  const re = /<img\b[^>]*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const tag = m[0]
    const pickAttr = (name: string): string | null => {
      const r = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i")
      const x = r.exec(tag)
      return x ? (x[2] ?? x[3] ?? null) : null
    }
    for (const attr of ["src", "data-src", "data-original", "data-lazy-src"]) {
      const v = pickAttr(attr)
      if (v) out.push({ srcLike: v, tag })
    }
    const srcset = pickAttr("srcset")
    if (srcset) {
      for (const u of parseSrcset(srcset)) out.push({ srcLike: u, tag })
    }
  }
  // Also pick up <source srcset="…"> inside <picture>.
  const sourceRe = /<source\b[^>]*>/gi
  while ((m = sourceRe.exec(html)) !== null) {
    const tag = m[0]
    const ss = /\bsrcset\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag)
    if (ss) {
      for (const u of parseSrcset(ss[2] ?? ss[3] ?? "")) out.push({ srcLike: u, tag })
    }
  }
  return out
}

function parseSrcset(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim().split(/\s+/)[0])
    .filter((s) => s.length > 0)
}

function extractInlineBackgroundImages(html: string): string[] {
  // Two sources: inline `style="…background-image:url(…)…"` and any url(…)
  // inside <style>…</style> blocks.
  const out: string[] = []

  const inlineRe = /\bstyle\s*=\s*("([^"]*)"|'([^']*)')/gi
  let m: RegExpExecArray | null
  while ((m = inlineRe.exec(html)) !== null) {
    const style = m[2] ?? m[3] ?? ""
    for (const u of extractCssUrls(style)) out.push(u)
  }

  const blockRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi
  while ((m = blockRe.exec(html)) !== null) {
    for (const u of extractCssUrls(m[1])) out.push(u)
  }
  return out
}

function extractCssUrls(css: string): string[] {
  const re = /url\(\s*(["']?)([^"')]+)\1\s*\)/gi
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(css)) !== null) {
    const v = m[2]
    if (v && !v.startsWith("data:")) out.push(v)
  }
  return out
}

function extractStylesheetHrefs(html: string): string[] {
  const out: string[] = []
  const re = /<link\b[^>]*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const tag = m[0]
    const rel = /\brel\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag)
    if (!rel) continue
    const rv = (rel[2] ?? rel[3] ?? "").toLowerCase()
    if (!rv.split(/\s+/).includes("stylesheet")) continue
    const href = /\bhref\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag)
    if (href) out.push(href[2] ?? href[3] ?? "")
  }
  return out
}

function extractJsonLdImages(html: string): string[] {
  const out: string[] = []
  const re = /<script\b[^>]*type\s*=\s*("application\/ld\+json"|'application\/ld\+json')[^>]*>([\s\S]*?)<\/script>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    try {
      const data = JSON.parse(m[2])
      collectJsonLdImages(data, out)
    } catch {
      // some sites embed multiple JSON objects or invalid JSON — ignore
    }
  }
  return out
}

function collectJsonLdImages(node: unknown, out: string[]): void {
  if (!node) return
  if (typeof node === "string") return
  if (Array.isArray(node)) {
    for (const x of node) collectJsonLdImages(x, out)
    return
  }
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>
    // schema.org commonly uses both `image` and `logo` (Organization,
    // EducationalOrganization, etc.) as canonical brand-asset properties.
    for (const key of ["image", "logo"]) {
      const v = obj[key]
      if (typeof v === "string") out.push(v)
      else if (Array.isArray(v)) {
        for (const x of v) {
          if (typeof x === "string") out.push(x)
          else if (x && typeof x === "object") {
            const u = (x as Record<string, unknown>).url
            if (typeof u === "string") out.push(u)
          }
        }
      } else if (v && typeof v === "object") {
        const u = (v as Record<string, unknown>).url
        if (typeof u === "string") out.push(u)
      }
    }
    // recurse to find nested @graph / mainEntity / etc.
    for (const k of Object.keys(obj)) collectJsonLdImages(obj[k], out)
  }
}

// Scoring ---------------------------------------------------------------------
function scoreCandidate(input: {
  url: string
  type: CandidateType
  sameOrigin: boolean
  target?: string
}): { score: number; suggestedKind: SuggestedKind; reasons: string[] } {
  const { url, type, sameOrigin, target } = input
  const u = url.toLowerCase()
  const t = (target ?? "").toLowerCase()
  const reasons: string[] = []
  let score = 0
  let kind: SuggestedKind = "other"

  // Base score by candidate type — official-identity surfaces beat random
  // images.
  const baseByType: Record<CandidateType, number> = {
    og_image: 4,
    twitter_image: 3,
    img: 2,
    srcset: 2,
    css_background: 2,
    jsonld_image: 3,
    icon: 1,
    other: 1,
  }
  score += baseByType[type]
  reasons.push(`type:${type}+${baseByType[type]}`)

  if (sameOrigin) {
    score += 2
    reasons.push("same_origin+2")
  } else {
    reasons.push("cross_origin+0")
  }

  // Keyword heuristics.
  const LOGO_KW = ["logo", "wordmark", "logotype", "brand", "/vi/", "identity", "mark", "标志", "标识", "logo_w", "校徽"]
  const PHOTO_KW = ["hero", "banner", "cover", "campus", "gallery", "环境", "校园", "校区", "活动", "events", "news", "新闻"]
  const ICON_KW = ["favicon", "apple-touch-icon", "/icons/", "icon."]

  if (LOGO_KW.some((k) => u.includes(k))) {
    score += 5
    kind = "logo"
    reasons.push("kw:logo+5")
  } else if (ICON_KW.some((k) => u.includes(k)) || type === "icon") {
    score -= 2
    kind = "other"
    reasons.push("kw:icon-2")
  } else if (PHOTO_KW.some((k) => u.includes(k))) {
    score += 3
    kind = "campus"
    reasons.push("kw:photo+3")
  }

  if (type === "og_image" && kind === "other") {
    // og:image is almost always the canonical campaign / hero / event image.
    kind = "application"
    reasons.push("og→application")
  }

  // File-extension hints.
  if (/\.(png|jpg|jpeg|webp)(\?|$)/i.test(url)) {
    score += 1
    reasons.push("ext:raster+1")
  } else if (/\.svg(\?|$)/i.test(url)) {
    // SVG is auto-converted by research_asset_fetch but is still indicative.
    score += 1
    reasons.push("ext:svg+1")
  } else if (/\.gif(\?|$)/i.test(url)) {
    score += 0
    reasons.push("ext:gif+0")
  }

  // Target-name match in URL is a strong signal.
  if (t.length > 1 && u.includes(t.replace(/\s+/g, ""))) {
    score += 2
    reasons.push("target_in_url+2")
  }

  // Penalise common throwaways.
  if (/spacer|tracking|pixel|1x1|blank|placeholder|loading/.test(u)) {
    score -= 4
    reasons.push("throwaway-4")
  }

  return { score, suggestedKind: kind, reasons }
}

export default tool({
  description:
    "Scan an HTML page (and optionally its same-origin CSS files) for candidate image URLs " +
    "that Research should consider downloading via research_asset_fetch. Returns a scored list " +
    "of og:image / twitter:image / <img> (incl. lazy-load attrs) / srcset / inline & CSS " +
    "background-image / JSON-LD / favicon candidates with a suggested kind (logo|campus|...). " +
    "Read-only — does NOT download any image; Research picks which to fetch. Cost: up to 1 + " +
    "maxCssFiles HTTP fetches.",
  args: {
    runId: tool.schema.string(),
    pageUrl: tool.schema.string().describe("HTML page to scan (https URL)"),
    target: tool.schema
      .string()
      .optional()
      .describe("Brief target name (e.g. '上海创智学院'). Used to boost score for URLs that mention the target."),
    includeCss: tool.schema
      .boolean()
      .optional()
      .describe("If true (default), also fetch up to maxCssFiles same-origin CSS files to extract url(...) backgrounds."),
    maxCssFiles: tool.schema
      .number()
      .optional()
      .describe("Max same-origin CSS files to fetch (default 3, min 0, max 8)."),
    maxCandidates: tool.schema
      .number()
      .optional()
      .describe("Max candidates to return (default 30, min 1, max 100)."),
  },
  async execute(args) {
    const pageUrl = args.pageUrl
    const target = args.target
    const includeCss = args.includeCss ?? true
    const maxCssFiles = Math.min(Math.max(args.maxCssFiles ?? 3, 0), 8)
    const maxCandidates = Math.min(Math.max(args.maxCandidates ?? 30, 1), 100)

    const pageOrigin = originOf(pageUrl)
    if (!pageOrigin) {
      throw new Error(`research_asset_discover: invalid pageUrl "${pageUrl}"`)
    }

    const { text: html, finalUrl } = await fetchText(pageUrl, MAX_HTML_BYTES)
    const baseUrl = finalUrl
    const baseOrigin = originOf(baseUrl) ?? pageOrigin

    // Collect raw (unscored) candidates.
    type Raw = { href: string; type: CandidateType }
    const raw: Raw[] = []

    for (const v of extractMetaContent(html, "property", "og:image")) raw.push({ href: v, type: "og_image" })
    for (const v of extractMetaContent(html, "name", "twitter:image")) raw.push({ href: v, type: "twitter_image" })

    for (const v of extractLinkHrefs(html, ["icon", "shortcut icon", "apple-touch-icon", "apple-touch-icon-precomposed"])) {
      raw.push({ href: v, type: "icon" })
    }

    for (const { srcLike } of extractImgs(html)) {
      // <img srcset> values are reported via the srcset path inside
      // extractImgs already; we tag all of them as img here. The score is
      // identical regardless.
      raw.push({ href: srcLike, type: "img" })
    }

    for (const v of extractInlineBackgroundImages(html)) {
      raw.push({ href: v, type: "css_background" })
    }
    for (const v of extractJsonLdImages(html)) {
      raw.push({ href: v, type: "jsonld_image" })
    }

    // Fetch same-origin CSS files for additional url(...) candidates.
    if (includeCss && maxCssFiles > 0) {
      const sheets = extractStylesheetHrefs(html)
        .map((h) => safeResolve(h, baseUrl))
        .filter((u): u is string => !!u && originOf(u) === baseOrigin)
        .slice(0, maxCssFiles)
      for (const sheetUrl of sheets) {
        try {
          const { text: css } = await fetchText(sheetUrl, MAX_CSS_BYTES)
          for (const u of extractCssUrls(css)) {
            // Resolve relative to the stylesheet URL, not the page.
            const resolved = safeResolve(u, sheetUrl)
            if (resolved) raw.push({ href: resolved, type: "css_background" })
          }
        } catch {
          // tolerate individual CSS failures — keep going
        }
      }
    }

    // Resolve, dedupe, and score.
    const byUrl = new Map<string, Candidate>()
    for (const { href, type } of raw) {
      const resolved = safeResolve(href, baseUrl)
      if (!resolved) continue
      const sameOrigin = originOf(resolved) === baseOrigin
      const { score, suggestedKind, reasons } = scoreCandidate({
        url: resolved,
        type,
        sameOrigin,
        target,
      })
      const existing = byUrl.get(resolved)
      if (!existing || score > existing.score) {
        byUrl.set(resolved, {
          url: resolved,
          candidate_type: type,
          suggested_kind: suggestedKind,
          same_origin: sameOrigin,
          score,
          reasons,
        })
      }
    }

    const candidates = Array.from(byUrl.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, maxCandidates)

    return JSON.stringify(
      {
        ok: true,
        runId: args.runId,
        page_url: pageUrl,
        final_url: baseUrl,
        page_origin: baseOrigin,
        total_seen: raw.length,
        total_unique: byUrl.size,
        returned: candidates.length,
        candidates,
      },
      null,
      2,
    )
  },
})
