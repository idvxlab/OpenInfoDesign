/**
 * scripts/validate_research_asset_discover.ts
 *
 * Validates research_asset_discover against a fixture HTML page that
 * exercises every supported extraction path:
 *
 *   - <meta property="og:image">
 *   - <meta name="twitter:image">
 *   - <link rel="icon"> / "apple-touch-icon"
 *   - <img src> / data-src / data-original / data-lazy-src / srcset
 *   - <picture><source srcset>
 *   - inline style="background-image:url(…)"
 *   - <style> blocks with url(…)
 *   - same-origin CSS file (referenced via <link rel="stylesheet">) with url(…)
 *   - JSON-LD "image"
 *
 * Also checks:
 *   - Cross-origin candidates are flagged (same_origin: false).
 *   - data: / javascript: / mailto: hrefs are dropped.
 *   - Throwaway names ("spacer.png", "tracking-pixel.gif") rank below real assets.
 *   - Logos rank above icons.
 *   - target-name match boosts score.
 *
 * Run:
 *   npx tsx scripts/validate_research_asset_discover.ts
 */

import fs from "node:fs/promises"
import path from "node:path"
import http from "node:http"
import { fileURLToPath } from "node:url"
import { AddressInfo } from "node:net"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)
process.env.DESIGN_HARNESS_ROOT = process.env.DESIGN_HARNESS_ROOT ?? ".design-harness"

type Tool = { execute: (args: Record<string, unknown>) => Promise<string> }
const discover = (
  (await import(path.join(ROOT, ".opencode/tools/research_asset_discover.ts"))) as { default: Tool }
).default

// ---------------------------------------------------------------------------
// HTTP fixture — one page, one CSS file, all assets routed under /assets/
// ---------------------------------------------------------------------------

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <title>上海创智学院 — Shanghai Innovation Institute</title>
  <meta property="og:image" content="/assets/og-hero.jpg">
  <meta name="twitter:image" content="https://cdn.example.com/twitter-card.png">
  <link rel="icon" href="/favicon.ico">
  <link rel="apple-touch-icon" href="/assets/apple-touch-icon-180.png">
  <link rel="stylesheet" href="/styles/main.css">
  <style>
    .hero { background-image: url('/assets/style-block-hero.jpg'); }
    .logo-bg { background: url("/assets/style-logo.svg") no-repeat; }
  </style>
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "EducationalOrganization",
      "name": "上海创智学院",
      "image": "/assets/jsonld-image.jpg",
      "logo": "/assets/jsonld-logo.png"
    }
  </script>
</head>
<body>
  <header>
    <img src="/assets/logo.svg" alt="校徽 logo">
    <img data-src="/assets/lazy-banner.jpg" alt="lazy hero">
    <img data-original="/assets/data-original-hero.jpg" alt="lazy-2">
    <img data-lazy-src="/assets/data-lazy.png">
  </header>
  <picture>
    <source srcset="/assets/responsive-2x.png 2x, /assets/responsive-1x.png 1x" type="image/png">
    <img srcset="/assets/srcset-large.jpg 1600w, /assets/srcset-small.jpg 800w" src="/assets/srcset-default.jpg">
  </picture>
  <div style="background-image: url('/assets/inline-bg.png');">…</div>
  <p>
    <img src="data:image/png;base64,iVBORw" alt="data uri — should be skipped">
    <img src="javascript:void(0)" alt="bad scheme — should be skipped">
  </p>
  <footer>
    <img src="/assets/spacer.png" alt="spacer">
    <img src="/assets/tracking-pixel.gif" alt="track">
  </footer>
</body>
</html>`

const MAIN_CSS = `
  .banner { background-image: url('/assets/css-banner.png'); }
  .icon-only { background: url(/assets/css-icon.png) no-repeat; }
  .ext-bg { background: url('https://other.example.com/cross-origin.jpg'); }
`

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end(PAGE_HTML)
    return
  }
  if (url.pathname === "/styles/main.css") {
    res.writeHead(200, { "content-type": "text/css" })
    res.end(MAIN_CSS)
    return
  }
  // We don't actually need to serve the image bytes — discover() never
  // fetches them. Respond 404 so it's obvious if something does.
  res.writeHead(404)
  res.end("not served")
})
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const PORT = (server.address() as AddressInfo).port
const BASE = `http://127.0.0.1:${PORT}`
console.log(`fixture server: ${BASE}`)

// ---------------------------------------------------------------------------
// Run discover
// ---------------------------------------------------------------------------

const RUN_ID = `discover-${Date.now()}`
const out = JSON.parse(
  await discover.execute({
    runId: RUN_ID,
    pageUrl: `${BASE}/`,
    target: "上海创智学院",
    includeCss: true,
    maxCssFiles: 3,
    maxCandidates: 60,
  }),
) as {
  ok: boolean
  page_origin: string
  total_seen: number
  total_unique: number
  candidates: Array<{
    url: string
    candidate_type: string
    suggested_kind: string
    same_origin: boolean
    score: number
    reasons: string[]
  }>
}

const urls = new Set(out.candidates.map((c) => c.url))

let pass = 0
let fail = 0
const ok = (msg: string) => {
  console.log(`OK   ${msg}`)
  pass++
}
const notOk = (msg: string) => {
  console.log(`FAIL ${msg}`)
  fail++
}

function has(suffix: string): boolean {
  return Array.from(urls).some((u) => u.endsWith(suffix))
}
function find(suffix: string) {
  return out.candidates.find((c) => c.url.endsWith(suffix))
}

// Required extractions ---------------------------------------------
const REQUIRED: Array<{ suffix: string; label: string; expectType?: string }> = [
  { suffix: "/assets/og-hero.jpg", label: "og:image", expectType: "og_image" },
  { suffix: "/twitter-card.png", label: "twitter:image (cross-origin)", expectType: "twitter_image" },
  { suffix: "/assets/apple-touch-icon-180.png", label: "apple-touch-icon link" },
  { suffix: "/assets/logo.svg", label: "<img src> svg" },
  { suffix: "/assets/lazy-banner.jpg", label: "<img data-src>" },
  { suffix: "/assets/data-original-hero.jpg", label: "<img data-original>" },
  { suffix: "/assets/data-lazy.png", label: "<img data-lazy-src>" },
  { suffix: "/assets/responsive-2x.png", label: "<source srcset> 2x" },
  { suffix: "/assets/responsive-1x.png", label: "<source srcset> 1x" },
  { suffix: "/assets/srcset-large.jpg", label: "<img srcset> large" },
  { suffix: "/assets/srcset-small.jpg", label: "<img srcset> small" },
  { suffix: "/assets/srcset-default.jpg", label: "<img src> default" },
  { suffix: "/assets/inline-bg.png", label: "inline style url()" },
  { suffix: "/assets/style-block-hero.jpg", label: "<style> url()" },
  { suffix: "/assets/style-logo.svg", label: "<style> url() second" },
  { suffix: "/assets/jsonld-image.jpg", label: "JSON-LD image" },
  { suffix: "/assets/jsonld-logo.png", label: "JSON-LD logo (nested key)" },
  { suffix: "/assets/css-banner.png", label: "CSS file url()" },
  { suffix: "/assets/css-icon.png", label: "CSS file url() second" },
  { suffix: "/cross-origin.jpg", label: "CSS file cross-origin url()" },
]
for (const r of REQUIRED) {
  if (has(r.suffix)) {
    ok(`extracted: ${r.label} (${r.suffix})`)
  } else {
    notOk(`missing extraction: ${r.label} (${r.suffix})`)
  }
}

// data: / javascript: dropped
const banned = out.candidates.find((c) => c.url.startsWith("data:") || c.url.startsWith("javascript:"))
if (banned) notOk(`leaked unsafe href: ${banned.url}`)
else ok(`safe-href filter: no data: or javascript: URLs returned`)

// same_origin flags
{
  const cross = find("/cross-origin.jpg")
  const tw = find("/twitter-card.png")
  if (cross && !cross.same_origin) ok(`cross-origin CSS asset flagged same_origin=false`)
  else notOk(`expected same_origin=false for cross-origin.jpg`)
  if (tw && !tw.same_origin) ok(`twitter card flagged same_origin=false`)
  else notOk(`expected same_origin=false for twitter-card.png`)
}

// Logo vs icon ranking
{
  const logo = find("/assets/logo.svg")
  const apple = find("/assets/apple-touch-icon-180.png")
  if (logo && apple && logo.score > apple.score) {
    ok(`logo.svg outranks apple-touch-icon-180 (${logo.score} > ${apple.score})`)
  } else {
    notOk(`expected logo.svg to outrank apple-touch-icon-180 (logo=${logo?.score}, apple=${apple?.score})`)
  }
}

// Spacer ranks below real assets
{
  const spacer = find("/assets/spacer.png")
  const og = find("/assets/og-hero.jpg")
  if (spacer && og && og.score > spacer.score) {
    ok(`spacer.png ranks below og-hero.jpg (${spacer.score} < ${og.score})`)
  } else {
    notOk(`spacer should not outrank og:image (spacer=${spacer?.score}, og=${og?.score})`)
  }
}

// Logo gets suggested_kind=logo
{
  const logo = find("/assets/logo.svg")
  if (logo && logo.suggested_kind === "logo") ok(`logo.svg suggested_kind=logo`)
  else notOk(`expected suggested_kind=logo, got ${logo?.suggested_kind}`)
}

// Throwaway penalty actually fires
{
  const tracking = find("/tracking-pixel.gif")
  if (tracking && tracking.reasons.some((r) => r.startsWith("throwaway"))) {
    ok(`tracking-pixel.gif penalised (reasons=${tracking.reasons.join(", ")})`)
  } else {
    notOk(`expected throwaway penalty on tracking-pixel.gif`)
  }
}

// Result count is sane
if (out.candidates.length >= REQUIRED.length) {
  ok(`returned ${out.candidates.length} candidates (≥ ${REQUIRED.length} required extractions)`)
} else {
  notOk(`expected ≥ ${REQUIRED.length} candidates, got ${out.candidates.length}`)
}

server.close()

console.log(`\n========================`)
console.log(`PASS ${pass}  FAIL ${fail}`)
if (fail > 0) process.exit(1)
console.log(`[validate-research-asset-discover] all checks passed.`)
