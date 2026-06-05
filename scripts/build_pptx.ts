/**
 * scripts/build_pptx.ts
 *
 * Build the editable 3-slide 16:9 PPTX deck (docs/tech-slides.pptx).
 *
 *   Slide 1 — 拓扑：项目经理 + 四位专家
 *   Slide 2 — 系统设计：先看 design system，再看具体 designs
 *   Slide 3 — 案例验证：上海创智学院品牌形象
 *
 * Run with:
 *   pnpm tsx scripts/build_pptx.ts
 *
 * Requires the figures and thumbs to exist; if not, run
 *   pnpm tsx scripts/generate_tech_slides.ts
 * first.
 */

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import PptxGenJSDefault from "pptxgenjs"
// pptxgenjs is a CJS module whose constructor lives on .default when imported
// from an ESM-mode (`"type": "module"`) package via tsx.
const PptxGenJS: any = (PptxGenJSDefault as any).default ?? PptxGenJSDefault

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)

// ---------------------------------------------------------------------------
// design tokens — keep in lock-step with docs/tech-slides.html
// ---------------------------------------------------------------------------
const C = {
  paper: "F4F6FA",
  panel: "FBFAF5",
  ink: "0A1A2F",
  signal: "1E5DCF",
  alert: "C8302A",
  amber: "E8A833",
  green: "1B8A52",
  teal: "2A8E8A",
  mute: "5A6478",
  hair: "D2CFC7",
  white: "FFFFFF",
}
const FONT_SANS = "Microsoft YaHei"
const FONT_MONO = "Consolas"

// ---------------------------------------------------------------------------
// assets
// ---------------------------------------------------------------------------
const FIG = {
  topology: "docs/slides/fig-01-topology.png",
  flow: "docs/slides/fig-02-info-flow.png",
  rubric: "docs/slides/fig-03-rubric-scores.png",
}
const THUMBS: Array<{ src: string; num: string; zh: string; tag: "E" | "G" }> = [
  { src: "docs/slides/sii-thumbs/01-logo-application.png", num: "01", zh: "Logo 应用海报", tag: "E" },
  { src: "docs/slides/sii-thumbs/02-brand-color.png",       num: "02", zh: "品牌色彩海报", tag: "G" },
  { src: "docs/slides/sii-thumbs/03-typography.png",        num: "03", zh: "字体规范",     tag: "G" },
  { src: "docs/slides/sii-thumbs/04-motif-system.png",      num: "04", zh: "母题系统",     tag: "G" },
  { src: "docs/slides/sii-thumbs/05-campaign-openday.png",  num: "05", zh: "开放日海报",   tag: "E" },
  { src: "docs/slides/sii-thumbs/06-event-techfest.png",    num: "06", zh: "活动海报",     tag: "E" },
  { src: "docs/slides/sii-thumbs/07-social-announce.png",   num: "07", zh: "社交方卡",     tag: "G" },
  { src: "docs/slides/sii-thumbs/08-social-quote.png",      num: "08", zh: "社交语录卡",   tag: "G" },
  { src: "docs/slides/sii-thumbs/09-stationery-card.png",   num: "09", zh: "名片 / 信笺",  tag: "E" },
  { src: "docs/slides/sii-thumbs/10-signage-lobby.png",     num: "10", zh: "大厅导视",     tag: "E" },
  { src: "docs/slides/sii-thumbs/11-merch-tote.png",        num: "11", zh: "Tote 周边",    tag: "E" },
]
for (const f of [FIG.topology, FIG.flow, FIG.rubric, ...THUMBS.map((t) => t.src)]) {
  if (!fs.existsSync(f)) {
    console.error(`[build_pptx] missing required asset: ${f}`)
    console.error("[build_pptx] run `pnpm tsx scripts/generate_tech_slides.ts` first.")
    process.exit(1)
  }
}

// ---------------------------------------------------------------------------
// pptx setup
// ---------------------------------------------------------------------------
const pptx = new PptxGenJS()
pptx.layout = "LAYOUT_WIDE" // 13.333 × 7.5 in
pptx.title = "奥卡姆 Harness · 技术说明"
pptx.author = "OpenCode AI Design Harness"
pptx.company = "OpenCode"

// ---------------------------------------------------------------------------
// reusable helpers
// ---------------------------------------------------------------------------
function paperBackground(s: any) {
  s.background = { color: C.paper }
}
function chromeTop(s: any, eyebrow: string, pageN: number) {
  s.addText(eyebrow, {
    x: 0.55, y: 0.28, w: 7.5, h: 0.3,
    fontFace: FONT_MONO, fontSize: 11, color: C.signal, bold: true, charSpacing: 2,
  })
  s.addText(`AI DESIGN AGENT HARNESS · 技术说明 · 3 页之 ${pageN}`, {
    x: 7.0, y: 0.28, w: 5.78, h: 0.3,
    fontFace: FONT_MONO, fontSize: 10, color: C.mute, align: "right", charSpacing: 2,
  })
}
function chromeBottom(s: any, left: string, right: string) {
  s.addShape("line", {
    x: 0.55, y: 7.05, w: 12.23, h: 0,
    line: { color: C.hair, width: 0.5 },
  })
  s.addText(left, {
    x: 0.55, y: 7.12, w: 7, h: 0.3,
    fontFace: FONT_MONO, fontSize: 9, color: C.mute, charSpacing: 2,
  })
  s.addText(right, {
    x: 6.5, y: 7.12, w: 6.28, h: 0.3,
    fontFace: FONT_MONO, fontSize: 9, color: C.mute, align: "right", charSpacing: 2,
  })
}

// ===========================================================================
// SLIDE 1 / 3 — 拓扑：项目经理 + 四位专家
// ===========================================================================
{
  const s = pptx.addSlide()
  paperBackground(s)
  chromeTop(s, "01 · 奥卡姆 HARNESS · 拓扑", 1)

  const lx = 0.6
  const lw = 5.4

  // eyebrow
  s.addText("TOPOLOGY · 角色分工", {
    x: lx, y: 0.85, w: lw, h: 0.25,
    fontFace: FONT_MONO, fontSize: 10, color: C.mute, charSpacing: 3, bold: true,
  })

  // H1 — short, direct
  s.addText("一位项目经理，四位专家。", {
    x: lx, y: 1.12, w: lw, h: 0.95,
    fontFace: FONT_SANS, fontSize: 34, bold: true, color: C.ink,
    lineSpacingMultiple: 1.05,
  })

  // subtitle — 奥卡姆 principle in plain words
  s.addText(
    "我们叫它「奥卡姆 Harness」。原则只有两条：保持克制，少即是多；如无必要，勿增实体。",
    {
      x: lx, y: 2.18, w: lw, h: 0.78,
      fontFace: FONT_SANS, fontSize: 13.5, color: C.mute,
      lineSpacingMultiple: 1.45,
    },
  )

  // accent rule
  s.addShape("rect", {
    x: lx, y: 3.02, w: 0.55, h: 0.06,
    fill: { color: C.signal }, line: { color: C.signal, width: 0 },
  })

  // 5 role rows
  const roleY = 3.22
  const roleH = 0.56
  type Role = { name: string; metaphor: string; line: string; family: "Claude" | "GPT"; accent?: string }
  const roles: Role[] = [
    {
      name: "design-primary",
      metaphor: "项目经理",
      line: "与用户对话，把 brief 想透，再把任务分发给四位专家。",
      family: "Claude",
    },
    {
      name: "design-research",
      metaphor: "研究员",
      line: "「巧妇难为无米之炊」 — 先把官方素材和背景资料收齐。",
      family: "GPT",
    },
    {
      name: "design-planner",
      metaphor: "规划师",
      line: "锁定 design system 与设计品类，写出可执行的清单。",
      family: "Claude",
    },
    {
      name: "design-designer",
      metaphor: "执行者",
      line: "真正动手画图，调用 image_edit / image_generate 出稿。",
      family: "Claude",
      accent: C.signal,
    },
    {
      name: "design-critic",
      metaphor: "质检员",
      line: "「吾日三省吾身」 — 每一轮都打分，不合格就给一份改稿清单。",
      family: "GPT",
      accent: C.alert,
    },
  ]
  roles.forEach((r, i) => {
    const y = roleY + i * (roleH + 0.10)
    const stripeColor = r.accent ?? (r.family === "Claude" ? C.signal : C.alert)
    // left rule
    s.addShape("rect", {
      x: lx, y, w: 0.05, h: roleH,
      fill: { color: stripeColor }, line: { color: stripeColor, width: 0 },
    })
    // name + metaphor + family chip
    s.addText(
      [
        { text: r.name, options: { fontFace: FONT_MONO, fontSize: 12, bold: true, color: C.ink } },
        { text: "　·　", options: { fontFace: FONT_SANS, fontSize: 12, color: C.mute } },
        { text: r.metaphor, options: { fontFace: FONT_SANS, fontSize: 13.5, bold: true, color: C.ink } },
        { text: "　", options: { fontFace: FONT_SANS, fontSize: 10 } },
        { text: r.family, options: { fontFace: FONT_MONO, fontSize: 10.5, color: stripeColor, bold: true } },
      ],
      {
        x: lx + 0.18, y, w: lw - 0.20, h: 0.28, valign: "top",
      },
    )
    // explanation line
    s.addText(r.line, {
      x: lx + 0.18, y: y + 0.30, w: lw - 0.20, h: 0.32,
      fontFace: FONT_SANS, fontSize: 11.5, color: C.ink,
      lineSpacingMultiple: 1.30,
    })
  })

  // single-line footnote (cross-family pair)
  s.addText(
    "动手的人（Designer · Claude）和审稿的人（Critic · GPT）刻意不同族 —— 审稿不继承动手的偏好。",
    {
      x: lx, y: 6.55, w: lw, h: 0.40,
      fontFace: FONT_SANS, fontSize: 10.5, color: C.mute, italic: true, lineSpacingMultiple: 1.35,
    },
  )

  // right figure
  s.addImage({
    path: FIG.topology,
    x: 6.30, y: 0.95, w: 6.25, h: 5.85,
  })

  chromeBottom(
    s,
    "奥卡姆 Harness · 一位项目经理 · 四位专家",
    "FIG. 01 · 拓扑由 gpt-image-2 渲染",
  )
}

// ===========================================================================
// SLIDE 2 / 3 — 系统设计：先看 design system，再看具体 designs
// ===========================================================================
{
  const s = pptx.addSlide()
  paperBackground(s)
  chromeTop(s, "02 · 奥卡姆 HARNESS · 系统设计", 2)

  // title block (full width)
  s.addText("SYSTEM DESIGN · 三件最重要的事", {
    x: 0.6, y: 0.85, w: 8, h: 0.25,
    fontFace: FONT_MONO, fontSize: 10, color: C.mute, charSpacing: 3, bold: true,
  })
  s.addText("先看 design system，再看具体 designs。", {
    x: 0.6, y: 1.12, w: 11.5, h: 0.85,
    fontFace: FONT_SANS, fontSize: 30, bold: true, color: C.ink,
    lineSpacingMultiple: 1.05,
  })
  s.addText(
    "「工欲善其事，必先利其器」 — Harness 在动笔之前做的几个小决定。",
    {
      x: 0.6, y: 2.05, w: 11.5, h: 0.4,
      fontFace: FONT_SANS, fontSize: 13.5, color: C.mute,
    },
  )
  s.addShape("rect", {
    x: 0.6, y: 2.50, w: 0.55, h: 0.06,
    fill: { color: C.signal }, line: { color: C.signal, width: 0 },
  })

  // body: 3 principles (stacked, left) + info-flow figure (right)
  const px = 0.6
  const pw = 6.6
  const principles: Array<{ lead: string; head: string; body: any[]; stripe: string }> = [
    {
      lead: "PRINCIPLE 01 · 设计意图先行",
      head: "先想透「要什么」 — MI · BI · VI 三轮澄清",
      stripe: C.signal,
      body: [
        { text: "理念识别", options: { fontFace: FONT_SANS, fontSize: 11, bold: true, color: C.ink } },
        { text: " (MI) → ", options: { fontFace: FONT_SANS, fontSize: 11, color: C.ink } },
        { text: "行为识别", options: { fontFace: FONT_SANS, fontSize: 11, bold: true, color: C.ink } },
        { text: " (BI) → ", options: { fontFace: FONT_SANS, fontSize: 11, color: C.ink } },
        { text: "视觉识别", options: { fontFace: FONT_SANS, fontSize: 11, bold: true, color: C.ink } },
        { text: " (VI)。", options: { fontFace: FONT_SANS, fontSize: 11, color: C.ink, breakLine: true } },
        { text: "Primary 与用户对话三轮，把抽象 brief 落成可设计的目标，再交给 Planner。", options: { fontFace: FONT_SANS, fontSize: 11, color: C.mute } },
      ],
    },
    {
      lead: "PRINCIPLE 02 · 系统先于作品",
      head: "Design system 是单一事实源",
      stripe: C.teal,
      body: [
        { text: "风格的统一来自系统，不是单件作品。", options: { fontFace: FONT_SANS, fontSize: 11, color: C.ink, breakLine: true } },
        { text: "Planner 先锁定调色板、字体、母题，11 件交付物全部从同一份 ", options: { fontFace: FONT_SANS, fontSize: 11, color: C.mute } },
        { text: "design_system.json", options: { fontFace: FONT_MONO, fontSize: 10.5, color: C.mute } },
        { text: " 出发。", options: { fontFace: FONT_SANS, fontSize: 11, color: C.mute } },
      ],
    },
    {
      lead: "PRINCIPLE 03 · 各管各的目录",
      head: "状态留在文件里，交换的是信号",
      stripe: C.amber,
      body: [
        { text: "Research → research/，Planner → plan/，Designer → artifacts/，Critic → review/。", options: { fontFace: FONT_MONO, fontSize: 10.5, color: C.ink, breakLine: true } },
        { text: "智能体彼此只交换简短的信号（", options: { fontFace: FONT_SANS, fontSize: 11, color: C.mute } },
        { text: "bus.jsonl", options: { fontFace: FONT_MONO, fontSize: 10.5, color: C.mute } },
        { text: "），不传长上下文。", options: { fontFace: FONT_SANS, fontSize: 11, color: C.mute } },
      ],
    },
  ]

  const pStartY = 2.68
  const pH = 1.28
  const pGap = 0.14
  principles.forEach((p, i) => {
    const y = pStartY + i * (pH + pGap)
    // body card
    s.addShape("rect", {
      x: px, y, w: pw, h: pH,
      fill: { color: C.white }, line: { color: C.hair, width: 0.75 },
    })
    // left stripe (6px)
    s.addShape("rect", {
      x: px, y, w: 0.07, h: pH,
      fill: { color: p.stripe }, line: { color: p.stripe, width: 0 },
    })
    // lead (eyebrow)
    s.addText(p.lead, {
      x: px + 0.22, y: y + 0.14, w: pw - 0.40, h: 0.22,
      fontFace: FONT_MONO, fontSize: 9.5, color: p.stripe, charSpacing: 2.5, bold: true,
    })
    // head
    s.addText(p.head, {
      x: px + 0.22, y: y + 0.34, w: pw - 0.40, h: 0.34,
      fontFace: FONT_SANS, fontSize: 15, bold: true, color: C.ink,
    })
    // body
    s.addText(p.body, {
      x: px + 0.22, y: y + 0.72, w: pw - 0.40, h: pH - 0.78,
      lineSpacingMultiple: 1.45, valign: "top",
    })
  })

  // right side: info-flow figure
  const rX = 7.5
  s.addText("INFORMATION FLOW · 信息流回路", {
    x: rX, y: 2.80, w: 5.35, h: 0.25,
    fontFace: FONT_MONO, fontSize: 10, color: C.mute, charSpacing: 2.5, bold: true,
  })
  s.addImage({
    path: FIG.flow,
    x: rX, y: 3.10, w: 5.30, h: 3.40,
  })
  s.addText(
    "Primary → Research → Planner → Designer ⇄ Critic → export。最多两轮修订，过不去就归档。",
    {
      x: rX, y: 6.55, w: 5.35, h: 0.40,
      fontFace: FONT_SANS, fontSize: 11, color: C.mute, italic: true,
      lineSpacingMultiple: 1.4,
    },
  )

  chromeBottom(
    s,
    "奥卡姆 Harness · 设计意图先行 · 系统先于作品 · 各管各的目录",
    "FIG. 02 · 信息流由 gpt-image-2 渲染",
  )
}

// ===========================================================================
// SLIDE 3 / 3 — 案例验证 · SII 品牌形象（layout unchanged）
// ===========================================================================
{
  const s = pptx.addSlide()
  paperBackground(s)
  chromeTop(s, "03 · 案例验证", 3)

  // title row
  s.addText("CASE STUDY · 上海创智学院品牌形象", {
    x: 0.6, y: 0.85, w: 9, h: 0.25,
    fontFace: FONT_MONO, fontSize: 10, color: C.mute, charSpacing: 3, bold: true,
  })
  s.addText("11 张 PNG · 1 份 gallery · Critic 评分通过", {
    x: 0.6, y: 1.10, w: 11.5, h: 0.6,
    fontFace: FONT_SANS, fontSize: 26, bold: true, color: C.ink,
  })
  s.addText(
    [
      { text: "一次 ", options: { fontFace: FONT_SANS, fontSize: 13, color: C.mute } },
      { text: "/design", options: { fontFace: FONT_MONO, fontSize: 13, color: C.ink, bold: true } },
      { text: " 命令 → MI/BI/VI 三轮澄清 → 真实运行 · 自动修订 · 完整可追溯。", options: { fontFace: FONT_SANS, fontSize: 13, color: C.mute } },
    ],
    { x: 0.6, y: 1.70, w: 11.5, h: 0.4 },
  )

  // PASS pill
  s.addShape("roundRect", {
    x: 0.6, y: 2.25, w: 4.6, h: 0.45, rectRadius: 0.225,
    fill: { color: C.green }, line: { color: C.green, width: 0 },
  })
  s.addText("✓ PASS　·　hard_fail: false　·　grounded 9 / 11　·　revisions r1 × 11", {
    x: 0.6, y: 2.25, w: 4.6, h: 0.45,
    fontFace: FONT_SANS, fontSize: 11, bold: true, color: C.white,
    align: "center", valign: "middle",
  })

  // /design command box
  s.addShape("rect", {
    x: 5.3, y: 2.25, w: 7.45, h: 0.45,
    fill: { color: C.panel }, line: { color: C.hair, width: 0.75 },
  })
  s.addText(
    "$ /design 请为上海创智学院做一套品牌形象设计，请使用专业美观合适的 design system，并且包含不同的设计品类并认真分类",
    {
      x: 5.42, y: 2.25, w: 7.21, h: 0.45,
      fontFace: FONT_MONO, fontSize: 10, color: C.ink, valign: "middle",
    },
  )

  // mosaic on the left
  s.addText("11 件真实交付物 · 6 个品类 · 由 Designer 实际产出", {
    x: 0.6, y: 2.92, w: 7.5, h: 0.25,
    fontFace: FONT_MONO, fontSize: 10, color: C.mute, charSpacing: 2, bold: true,
  })
  const mosaicX = 0.6
  const mosaicY = 3.22
  const cols = 4
  const cellGap = 0.10
  const mosaicW = 7.50
  const cellW = (mosaicW - cellGap * (cols - 1)) / cols
  const cellH = cellW * 0.72
  for (let i = 0; i < THUMBS.length; i++) {
    const t = THUMBS[i]
    const r = Math.floor(i / cols)
    const c = i % cols
    const x = mosaicX + c * (cellW + cellGap)
    const y = mosaicY + r * (cellH + cellGap)
    s.addShape("rect", {
      x, y, w: cellW, h: cellH,
      fill: { color: C.white }, line: { color: C.hair, width: 0.75 },
    })
    s.addImage({
      path: t.src,
      x: x + 0.03, y: y + 0.03, w: cellW - 0.06, h: cellH - 0.40,
      sizing: { type: "cover", w: cellW - 0.06, h: cellH - 0.40 },
    })
    s.addShape("rect", {
      x, y: y + cellH - 0.36, w: cellW, h: 0.36,
      fill: { color: C.white }, line: { color: C.hair, width: 0.5 },
    })
    s.addText(
      [
        { text: t.num + "　", options: { fontFace: FONT_MONO, fontSize: 9, color: C.signal, bold: true } },
        { text: t.zh, options: { fontFace: FONT_SANS, fontSize: 9.5, color: C.ink, bold: true } },
      ],
      { x: x + 0.08, y: y + cellH - 0.34, w: cellW - 0.16, h: 0.30, valign: "middle" },
    )
    s.addShape("rect", {
      x: x + cellW - 0.30, y: y + 0.06, w: 0.22, h: 0.22,
      fill: { color: t.tag === "E" ? C.alert : C.signal },
      line: { color: t.tag === "E" ? C.alert : C.signal, width: 0 },
    })
    s.addText(t.tag, {
      x: x + cellW - 0.30, y: y + 0.06, w: 0.22, h: 0.22,
      fontFace: FONT_MONO, fontSize: 9, bold: true, color: C.white,
      align: "center", valign: "middle",
    })
  }
  // 12th gallery tile
  {
    const i = 11
    const r = Math.floor(i / cols)
    const c = i % cols
    const x = mosaicX + c * (cellW + cellGap)
    const y = mosaicY + r * (cellH + cellGap)
    s.addShape("rect", {
      x, y, w: cellW, h: cellH,
      fill: { color: C.ink }, line: { color: C.ink, width: 0 },
    })
    s.addText(
      [
        { text: "+ 00-gallery.html", options: { fontFace: FONT_MONO, fontSize: 11, color: C.white, bold: true, breakLine: true } },
        { text: " ", options: { breakLine: true } },
        { text: "自包含 gallery · 唯一允许的 HTML", options: { fontFace: FONT_SANS, fontSize: 9.5, color: "B7C1D2" } },
      ],
      { x, y, w: cellW, h: cellH, align: "center", valign: "middle", lineSpacingMultiple: 1.4 },
    )
  }
  // mosaic caption
  s.addShape("rect", {
    x: mosaicX, y: mosaicY + 3 * (cellH + cellGap) + 0.05, w: 0.18, h: 0.16,
    fill: { color: C.alert }, line: { color: C.alert, width: 0 },
  })
  s.addText(
    [
      { text: "E · image_edit", options: { fontFace: FONT_SANS, fontSize: 10, color: C.ink, bold: true } },
      { text: "　接地于 research/assets/（7 件）", options: { fontFace: FONT_SANS, fontSize: 10, color: C.mute } },
    ],
    { x: mosaicX + 0.25, y: mosaicY + 3 * (cellH + cellGap) + 0.0, w: 3.5, h: 0.30, valign: "middle" },
  )
  s.addShape("rect", {
    x: mosaicX + 3.9, y: mosaicY + 3 * (cellH + cellGap) + 0.05, w: 0.18, h: 0.16,
    fill: { color: C.signal }, line: { color: C.signal, width: 0 },
  })
  s.addText(
    [
      { text: "G · image_generate", options: { fontFace: FONT_SANS, fontSize: 10, color: C.ink, bold: true } },
      { text: "　无可用参考时生成（5 件）", options: { fontFace: FONT_SANS, fontSize: 10, color: C.mute } },
    ],
    { x: mosaicX + 4.15, y: mosaicY + 3 * (cellH + cellGap) + 0.0, w: 3.5, h: 0.30, valign: "middle" },
  )

  // rubric chart + timeline on the right
  const rX = 8.40
  s.addText("Critic 第 2 轮 · 11 维评分", {
    x: rX, y: 2.92, w: 4.35, h: 0.25,
    fontFace: FONT_MONO, fontSize: 10, color: C.mute, charSpacing: 2, bold: true,
  })
  s.addImage({
    path: FIG.rubric,
    x: rX + 0.5, y: 3.18, w: 3.30, h: 2.40,
  })

  const tX = rX
  const tY = 5.62
  s.addText("流程时间线", {
    x: tX, y: tY, w: 4.35, h: 0.22,
    fontFace: FONT_MONO, fontSize: 10, color: C.mute, charSpacing: 2, bold: true,
  })
  const timelineSteps = [
    "MI / BI / VI 三轮澄清",
    "Research 抓取 6 张官方资产",
    "Planner 锁定 design_system.json",
    "Designer 渲染 11 件 PNG（E×7 · G×5）",
    "Critic R1 → 修订 → R2 = PASS",
    "export_package → final/",
  ]
  timelineSteps.forEach((step, i) => {
    const y = tY + 0.28 + i * 0.22
    s.addText(String(i + 1).padStart(2, "0"), {
      x: tX, y, w: 0.32, h: 0.20,
      fontFace: FONT_MONO, fontSize: 9, color: C.signal, bold: true, valign: "middle",
    })
    s.addText(step, {
      x: tX + 0.32, y, w: 4.0, h: 0.20,
      fontFace: FONT_SANS, fontSize: 10, color: C.ink, valign: "middle",
    })
  })

  chromeBottom(
    s,
    "完整结果 → outputs/runs/<runId>/final/00-index.html",
    "FIG. 03 · 评分图由 gpt-image-2 渲染",
  )
}

// ---------------------------------------------------------------------------
const OUT = path.join(ROOT, "docs", "tech-slides.pptx")
await pptx.writeFile({ fileName: OUT })
console.log(`[build_pptx] wrote ${path.relative(ROOT, OUT)}`)
console.log(`[build_pptx] open in PowerPoint / Keynote to edit.`)
