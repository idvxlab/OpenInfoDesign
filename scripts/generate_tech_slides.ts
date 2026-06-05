/**
 * scripts/generate_tech_slides.ts
 *
 * Hybrid approach for the 3-page technical deck:
 *   - Typographic content (titles, prose, lists, code blocks, tables) lives in
 *     docs/tech-slides.html — rendered crisply by the browser.
 *   - INTUITIVE CHARTS / DIAGRAMS are rendered as PNGs by the project's own
 *     image_edit tool (gpt-image-2 via /v1/images/edits) and embedded as
 *     figures inside the HTML slides.
 *
 * The two approaches complement each other:
 *   HTML = razor-sharp letterforms + perfectly aligned tables/code
 *   gpt-image-2 = a single, calm, designerly schematic that explains the
 *                 system at a glance — far more intuitive than ASCII boxes
 *
 * The PNGs produced here therefore contain NO slide titles, NO body essay
 * text, NO footers, NO eyebrow. Just the figure itself on warm paper, with
 * the figure's own minimal in-diagram labels. The HTML deck supplies the
 * surrounding prose.
 *
 * Outputs:
 *   docs/slides/fig-01-topology.png        1024 × 1024
 *   docs/slides/fig-02-info-flow.png       1024 × 1024
 *   docs/slides/fig-03-rubric-scores.png   1024 × 1536
 *
 * Run with:
 *   pnpm tsx scripts/generate_tech_slides.ts
 */

import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)

// --- minimal .env loader -----------------------------------------------------
async function loadDotEnv(): Promise<void> {
  try {
    const raw = await fs.readFile(path.join(ROOT, ".env"), "utf8")
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      const eq = trimmed.indexOf("=")
      if (eq < 0) continue
      const k = trimmed.slice(0, eq).trim()
      let v = trimmed.slice(eq + 1).trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1)
      }
      if (!process.env[k]) process.env[k] = v
    }
  } catch {
    /* optional */
  }
}
await loadDotEnv()

process.env.DESIGN_IMAGE_BACKEND = process.env.DESIGN_IMAGE_BACKEND ?? "codex"
process.env.DESIGN_HARNESS_ROOT = process.env.DESIGN_HARNESS_ROOT ?? ".design-harness"

const TOOL_DIR = path.join(ROOT, ".opencode", "tools")

type Tool = {
  execute(args: Record<string, unknown>): Promise<unknown>
}

const imageEdit = (
  (await import(path.join(TOOL_DIR, "image_edit.ts"))) as { default: Tool }
).default

const RUN_ID = "tech-deck-fig-" + new Date().toISOString().replace(/[:.]/g, "-")

await fs.mkdir(
  path.join(ROOT, ".design-harness", "runs", RUN_ID, "artifacts", "edits"),
  { recursive: true },
)

// --- shared visual system ----------------------------------------------------
// This is applied to every figure so all three diagrams feel like one set.
// Crucially: the figures are FIGURES, not slides. No titles, no chrome.
const HOUSE_STYLE = `
【这是一张技术示意图，不是一张幻灯片】
- 输出物只包含图本身（一张几何/数据示意图）。
- 不要在画面里渲染：幻灯片标题、眉题、副标题、页码、页眉装订条、页脚版权、任何整段说明文字（解释性文字会在外层 HTML 中渲染）。
- 仅允许出现：图内节点名 / 模型名 / 极简标签 / 坐标 / 图例（≤ 1 行）。
- 给图留充足的负空间，整张图四周至少留 60px 的呼吸边距。

【画布】
- 画幅严格按指定尺寸渲染。
- 背景：暖白纸面 #F4F6FA。叠加极淡的方格底纹（点阵或线网），透明度约 18%，颜色 #E5E8ED，作为蓝图工程图氛围。
- 风格关键词：瑞士极简 + 蓝图工程图 + AI 几何母题；学术出版品（剑桥大学出版社、Stripe Press、Linear、Wired 信息图）。
- 全部线条为 1.25–1.5px 实线，零阴影，零渐变，零 3D，零等距投影，零玻璃拟态。

【配色系统】
- 主墨色 ink 深海军 #0A1A2F
- 信号蓝 signal #1E5DCF（生产族 / Builder 路径 / Designer 边框）
- 警示朱红 alert #C8302A（验证族 / Critic 路径与边框 / 修订箭头）
- 强调琥珀 amber #E8A833（元数据 / 4 分扣分条）
- 实验绿 lab green #1B8A52（PASS / 5 分满分条）
- 辅助灰 mute #5A6478（说明性小字）
- 发丝线 #D2CFC7（1px hairline）

【字体】
- 中文：思源黑体 Heavy（粗）/ Regular（正文）/ Light（极小说明）
- 英文/数字：Inter Display Bold（标题词）/ Inter Regular（正文）
- 代码/标签 / 数据：JetBrains Mono
- 所有文字必须笔画清晰、无错字、无糊字、无伪汉字、无方块占位符；
- 节点内中文居中，标签英文左对齐或居中按布局选择。

【参考图使用方式】
所附参考图仅用于：取色板、字号比例、网格秩序、几何母题与排版克制感。
绝对不要复用其中的：具体文字内容、上海创智学院 logo、品牌色块、海报构图。
不要把这张技术示意图画成一张品牌海报。
`

// --- references (style anchors only) -----------------------------------------
const REFS_STYLE = [
  // brand color poster — palette, blueprint dots, hex labels, hairline rules
  "outputs/sii-replay/final/artifacts/generated-images/02-brand-color-poster.png",
  // motif system poster — 6-col blueprint grid, corner brackets, connective strokes
  "outputs/sii-replay/final/artifacts/generated-images/04-motif-system-poster.png",
  // typography specimen — hierarchy & weight contrast
  "outputs/sii-replay/final/artifacts/generated-images/03-typography-specimen.png",
]

// ============================================================================
// FIG 1 — 多智能体拓扑（径向星座图）  1024 × 1024
// ============================================================================
const PROMPT_FIG_01 = `${HOUSE_STYLE}

【本图主题】多智能体拓扑 — 一颗中央编排星 + 四颗子智能体卫星 + 一块底部文件黑板。
【画布】1024 × 1024 正方形。

【画面唯一允许出现的元素，从上到下】

(1) 顶端 USER 胶囊节点
- 居中放置，距上边距 90px。
- 圆角胶囊宽 240 × 高 48，白色填充，1.5px 深墨 #0A1A2F 描边。
- 内部 JetBrains Mono 14pt 深墨字：“USER · 终端 TUI”。
- 胶囊底部中点向下引出一条 1.25px 深墨实线，长度 90px，终止于 Primary 节点顶部中点。
- 这条线右侧 12px 处用 JetBrains Mono 11pt 深墨写一行指令注解：“/design 〈brief〉”。

(2) 中心 Primary 节点
- 屏幕正中略偏上（中心 y ≈ 470）。
- 圆角矩形宽 340 × 高 220，填充信号蓝 #1E5DCF，无描边。
- 节点内白色文字三行，居中：
    · Inter Display Bold 26pt：“design-primary”
    · 思源黑体 Medium 15pt：“primary · 编排器（orchestrator）”
    · JetBrains Mono 13pt：“Opus 4.7 (max)　·　temp 0.2”
- 节点正下方 14px 处用 JetBrains Mono 11pt 深墨写一行注脚（居中）：
    “task 工具仅 Primary 可调用 — 杜绝递归 fan-out”

(3) 四颗子智能体节点 — 围绕 Primary 在 10 / 2 / 4 / 8 点钟方向等距排布
- 每个节点：宽 230 × 高 140 圆角矩形，白色填充，1.5px 描边。
- 每个节点用一条 1.25px 实线从 Primary 边缘指向自身边缘，箭头是 8px 开口三角，方向从 Primary → 子节点。
- 实线中段用 JetBrains Mono 10.5pt 深墨写调用载荷标签（仅 1 个词）。
- 节点内文字三层（思源黑体 + Mono 混排）：
    · 顶部一行（Inter Display Bold 17pt 深墨）：智能体名
    · 中间一行（JetBrains Mono 11pt 深墨）：模型 + 温度
    · 底部一行（思源黑体 Regular 11pt 辅助灰 #5A6478）：能力标签

   ◆ 10 点钟位置 —— design-research
       模型行：“GPT-5.5 (high)　temp 0.1”
       标签行：“websearch · research_asset_*”
       箭头标签：“task(scope)”
       描边色：深墨 #0A1A2F（1.5px）

   ◆ 2 点钟位置 —— design-planner
       模型行：“Opus 4.7 (max)　temp 0.2”
       标签行：“design_system · ≥10 PNG manifest”
       箭头标签：“task(evidence)”
       描边色：深墨 #0A1A2F（1.5px）

   ◆ 4 点钟位置 —— design-designer
       模型行：“Opus 4.7 (max)　temp 0.7”
       标签行：“image_edit · image_generate”
       箭头标签：“task(plan)”
       描边色：信号蓝 #1E5DCF（粗 2.5px，整圈高亮）

   ◆ 8 点钟位置 —— design-critic
       模型行：“GPT-5.5 (high)　temp 0.1”
       标签行：“10 维 rubric · hard-fail gate”
       箭头标签：“task(artifacts)”
       描边色：警示朱红 #C8302A（粗 2.5px，整圈高亮）
       重要：这一圈是“朱红色”的方框线，必须明显能看出是红色而不是黑色。

(4) 底部文件黑板 slab
- 距下边距 90px 处放一条横贯主区域宽度的低矮长条：宽 780 × 高 90px。
- 白色填充，顶边 2px 深墨实线（强调“持久层”）。
- 长条内部左对齐两行 JetBrains Mono 12pt 深墨：
    “.design-harness/runs/〈runId〉/        ← 文件黑板（per-run · gitignored）”
    “bus.jsonl                                              ← 只追加的信号总线”
- 从四个子智能体节点底边 / 内侧边缘各引出一条 1px 虚线（dash 4-3，深墨），落入 slab 顶边。
- 这四条虚线不带任何箭头 —— 它们表示“共享读写”而非“调用”。

【极简图例 · 仅一行 · 紧贴 slab 下方 28px 处，居中】
（思源黑体 Regular 10.5pt 深墨，用全角分隔符 “　·　”）
“■ 信号蓝　Builder 族（Opus）　·　■ 朱红　Verifier 族（GPT-5.5）　·　─ 实线　task() 调用　·　┄ 虚线　共享文件黑板”

【再次强调，禁止出现】
任何幻灯片标题（如 “01 · 多智能体拓扑”、“TOPOLOGY”、“技术说明”）、副标题、长段落、页码标记、装订条、底部版权。整张图就是这颗“星座 + 黑板”示意图本身。
`

// ============================================================================
// FIG 2 — Harness 信息流回路（环形赛道图）  1024 × 1024
// ============================================================================
const PROMPT_FIG_02 = `${HOUSE_STYLE}

【本图主题】Harness 信息流回路 —— 五个智能体节点 + 一条至多两轮的修订回环 + 一颗 PASS 出口。
【画布】1024 × 1024 正方形。

【画面唯一允许出现的元素】

(1) 主跑道：一条横向跑道型流程，从上到下分两段。
- 上段（y ≈ 230）：四个节点等距排成一行
        Primary  ──task──▶  Research  ──evidence──▶  Planner  ──manifest──▶  Designer
- 下段（y ≈ 540）：Designer 通过一条向下的弯折线连到 Critic
        Designer ──artifacts──▶ Critic
- 节点：圆角矩形宽 170 × 高 78，白色填充，1.5px 描边。
- 节点内三行文字，居中：
    · 第 1 行（Inter Display Bold 16pt 深墨）：智能体名（design-primary / design-research …）
    · 第 2 行（JetBrains Mono 10pt 深墨）：模型 + 温度，如 “Opus 4.7 · t=0.7”
    · 第 3 行（思源黑体 Regular 10pt 辅助灰）：3–5 字角色注释，如 “编排器 / 研究员 / 计划者 / 设计师 / 评审者”

- 节点描边色：
    · Primary 节点：信号蓝 #1E5DCF（粗 2.5px）
    · Research 节点：深墨 #0A1A2F（1.5px）
    · Planner 节点：深墨 #0A1A2F（1.5px）
    · Designer 节点：信号蓝 #1E5DCF（粗 2.5px）
    · Critic 节点：警示朱红 #C8302A（粗 2.5px）

- 节点之间的连接箭头：1.5px 实线，8px 开口三角箭头。中段用 JetBrains Mono 10pt 深墨写载荷词（task / evidence / manifest / artifacts）。

(2) 修订回环（最关键的视觉）
- 从 Critic 节点左侧底边引出一条 1.5px 朱红 #C8302A 实线，向左平行延伸，
  然后向上 90° 折回，最后向右接到 Designer 节点左侧底边，形成一个长方形 U 字。
- U 字中段（即水平那段，y ≈ 540 上方一点）用 JetBrains Mono 11pt 朱红写：
    “revision_request　·　结构化 patch list　·　最多 2 轮”
- 这条线的箭头方向是 Designer ←─ Critic（箭头打在 Designer 边上）。

(3) PASS 出口
- 从 Critic 节点右侧引出一条 1.5px 实验绿 #1B8A52 实线，向右伸 80px，
  终止于一颗绿色圆角小药丸。
- 药丸宽 220 × 高 44，填充实验绿 #1B8A52，无描边，圆角胶囊。
- 药丸内白色文字两行：
    · Inter Display Bold 14pt：“✓ pass”
    · JetBrains Mono 11pt：“→ export_package · 用户”

(4) 调度参数小卡片 —— 紧贴主跑道上方 70px、靠右上角
- 一张宽 280 × 高 96 白色卡片，1px 深墨描边，圆角 4px。
- 顶端 6px 横色条：信号蓝 #1E5DCF。
- 卡片头（思源黑体 Heavy 12pt 深墨）：“运行时参数”
- 卡片正文（JetBrains Mono 10.5pt 深墨，3 行）：
    “DESIGN_AGENT_CONCURRENCY = 2”
    “DESIGN_MAX_REVISION_ROUNDS = 2”
    “subagent.task = deny  → 禁止递归 fan-out”

(5) 极简图例 · 单行 · 紧贴跑道下方 80px、居中
（思源黑体 Regular 10.5pt 深墨，全角分隔）
“─ 任务调用　·　─ 修订回环（朱红，最多 2 轮）　·　─ PASS 出口（绿色，进入 export_package）”

【再次强调，禁止出现】
任何幻灯片标题（如 “02 · HARNESS”、“信息流”）、副标题、文件目录 tree（tree 会在 HTML 外渲染）、四张并列的支柱卡片（也在 HTML 外渲染）、整段说明、页码、页脚版权。整张图就是这条“跑道 + 回环 + PASS 出口”示意图本身。
`

// ============================================================================
// FIG 3 — Critic 11 维评分图（水平条形 + R1→R2 修订小条）  1024 × 1536
// ============================================================================
const PROMPT_FIG_03 = `${HOUSE_STYLE}

【本图主题】Critic 第 2 轮的 11 维评分水平条形图 + 上方一颗 PASS 徽章 + 底部一条 R1→R2 修订轨迹。
【画布】1024 × 1536 竖向。

【画面唯一允许出现的元素，从上到下】

(1) 顶部 PASS 徽章 —— 居中
- 距上边距 100px。
- 一颗圆角胶囊，宽 360 × 高 72，填充实验绿 #1B8A52，无描边。
- 内部白色文字两行，居中：
    · Inter Display Bold 26pt：“✓ PASS”
    · JetBrains Mono 13pt：“hard_fail: false　·　grounded 9 / 11　·　revisions r1 × 11”

(2) 主图：11 维水平条形图
- 距 PASS 徽章下方 100px 开始。
- 整张图占满左右各 120px 内边距以内的中央区域（宽约 784px）。
- 每行结构（自上而下 11 行，行距均匀，行高 78px）：
    · 左半区：维度英文名（Inter Display Bold 15pt 深墨）+ 维度中文释义（思源黑体 Regular 12pt 辅助灰，位于英文名右侧 12px 处）。
    · 中区：一条 380px 长的灰色 1px 底框（#D2CFC7），底框右边缘对齐 “5 / 5” 那个位置。
    · 在底框内画一条 18px 高的得分条：
         - 满分 5 / 5 → 实验绿 #1B8A52 填满底框（380px）
         - 4 / 5    → 琥珀 #E8A833 填底框 80%（304px），底框末段保留 20% 灰色 1px 描边的空缺以示扣分
    · 右半区：JetBrains Mono 16pt 深墨右对齐数字 “5 / 5” 或 “4 / 5”。

- 精确按下列顺序渲染 11 行：

      requirement_coverage        要求覆盖率           5 / 5
      research_compliance         研究合规             5 / 5
      non_duplication             非重复               5 / 5
      reference_grounding         参考接地             4 / 5
      system_consistency          系统一致性           5 / 5
      visual_quality              视觉质量             5 / 5
      typography                  字体排印             4 / 5
      layout_hierarchy            版式层次             5 / 5
      professionalism             专业度               4 / 5
      cultural_appropriateness    文化适配             5 / 5
      deliverability              可交付性             5 / 5

(3) 修订轨迹小条 —— 紧贴主图下方 80px
- 一条 720px 宽 28px 高的水平迷你时间轴，居中放置。
- 时间轴是 1px 深墨实线，左端贴 JetBrains Mono 11pt 朱红 “R1”，右端贴 JetBrains Mono 11pt 实验绿 “R2 PASS”。
- 时间轴上从左到右等距摆 11 颗 12 × 12 的圆点，每颗圆点表示一件 PNG。
- 这 11 颗圆点全部填实验绿 #1B8A52（表示 R2 全部通过），但每颗圆点左下角粘一颗 6 × 6 朱红小方块（表示该件曾在 R1 触发过修订）。
- 时间轴下方居中 JetBrains Mono 10.5pt 深墨一行：
    “11 件 PNG · 全部经过一轮 patch-list 修订 · R2 全员 PASS”

【再次强调，禁止出现】
任何幻灯片标题（“03 · 案例验证”、“CRITIC SCORECARD”）、副标题、用户命令框、缩略图墙、品类清单、流程时间线段落（这些都会在外层 HTML 中渲染）。整张图就是“PASS 徽章 + 11 维条形图 + R1→R2 修订轨迹”这三件事。
`

// ----------------------------------------------------------------------------
const FIGURES = [
  {
    id: "fig-01-topology",
    purpose: "Tech deck figure 1 — Multi-agent radial topology (Chinese, no slide chrome)",
    prompt: PROMPT_FIG_01,
    size: "1024x1024",
    refs: REFS_STYLE,
  },
  {
    id: "fig-02-info-flow",
    purpose: "Tech deck figure 2 — Harness information-flow loop (Chinese, no slide chrome)",
    prompt: PROMPT_FIG_02,
    size: "1024x1024",
    refs: REFS_STYLE,
  },
  {
    id: "fig-03-rubric-scores",
    purpose: "Tech deck figure 3 — Critic 11-axis rubric bar chart + R1→R2 strip (Chinese, no slide chrome)",
    prompt: PROMPT_FIG_03,
    size: "1024x1536",
    refs: REFS_STYLE,
  },
]

const SLIDES_OUT_DIR = path.join(ROOT, "docs", "slides")
await fs.mkdir(SLIDES_OUT_DIR, { recursive: true })

console.log(`[tech-deck] runId  = ${RUN_ID}`)
console.log(`[tech-deck] backend = ${process.env.DESIGN_IMAGE_BACKEND}`)
console.log(`[tech-deck] model   = ${process.env.DESIGN_IMAGE_MODEL ?? "gpt-image-2"}`)
console.log("")

for (const fig of FIGURES) {
  console.log(`[tech-deck] rendering ${fig.id}  (${fig.size}, ${fig.refs.length} refs)`)
  const raw = (await imageEdit.execute({
    runId: RUN_ID,
    id: fig.id,
    purpose: fig.purpose,
    prompt: fig.prompt,
    referenceImagePaths: fig.refs,
    size: fig.size,
    count: 1,
    provider: "gpt-image-2",
  })) as string
  const parsed = JSON.parse(raw) as {
    ok: boolean
    items: Array<{ file: string }>
  }
  if (!parsed.ok || !parsed.items?.length) {
    console.error(`[tech-deck] ${fig.id} FAILED`)
    console.error(raw)
    process.exit(1)
  }
  const src = parsed.items[0].file
  const dst = path.join(SLIDES_OUT_DIR, `${fig.id}.png`)
  await fs.copyFile(src, dst)
  console.log(`[tech-deck] ${fig.id} → ${path.relative(ROOT, dst)}`)
}

console.log("")
console.log("[tech-deck] all three figures rendered.")
console.log("[tech-deck] open docs/tech-slides.html to view the full deck (HTML text + PNG figures).")
