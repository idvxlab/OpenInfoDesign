#!/usr/bin/env tsx
/**
 * validate_planner_handoff.ts
 *
 * Static contract check that:
 *   1. design-planner.md declares plan/design_system.json as a required output
 *      written FIRST (before deliverable_manifest.json).
 *   2. design-harness-protocol/SKILL.md lists plan/design_system.json in §1 and
 *      defines its schema in §10.
 *   3. design-primary.md instructs Primary to gate DESIGN on the existence +
 *      schema of design_system.json (a "PLAN→DESIGN gate" mention).
 *   4. design-designer.md reads design_system.json before other plan files.
 *   5. design-critic.md reads design_system.json in its inputs list.
 *   6. opencode.json permission lists artifact_lint (so the new lint can run).
 *
 * These are documentation contracts; they prevent silent regressions where a
 * future prompt edit drops the system from the read order.
 */

import fs from "node:fs"

function check(name: string, ok: boolean, detail?: string) {
  const mark = ok ? "ok" : "FAIL"
  const line = `[${mark}] ${name}${detail ? " — " + detail : ""}`
  if (!ok) {
    console.error(line)
    process.exitCode = 1
  } else {
    console.log(line)
  }
}

function read(p: string): string {
  return fs.readFileSync(p, "utf8")
}

const planner   = read(".opencode/agents/design-planner.md")
const designer  = read(".opencode/agents/design-designer.md")
const critic    = read(".opencode/agents/design-critic.md")
const primary   = read(".opencode/agents/design-primary.md")
const protocol  = read(".opencode/skills/design-harness-protocol/SKILL.md")
const config    = read("opencode.json")

// 1. Planner — design_system.json required + ordered FIRST.
check(
  "planner.md names plan/design_system.json as a required output",
  /plan\/design_system\.json/.test(planner),
)
check(
  "planner.md states design_system.json is written FIRST",
  /design_system\.json/i.test(planner) && /FIRST/i.test(planner),
)
check(
  "planner.md cites the schema reference to harness protocol §10",
  /design-harness-protocol.*§\s*10/i.test(planner) || /SKILL §10/i.test(planner),
)

// 2. Protocol skill — directory layout + §10.
check(
  "protocol SKILL §1 lists plan/design_system.json in run directory layout",
  /design_system\.json.*must-use design contract/.test(protocol),
)
check(
  "protocol SKILL §10 defines design-system contract",
  /## 10\. Design-system contract/.test(protocol),
)
check(
  "protocol SKILL §10 contains the canonical schema (schema_version + palette.tokens)",
  /schema_version/.test(protocol) && /palette/.test(protocol) && /tokens/.test(protocol),
)
check(
  "protocol hand-off contract for PLAN now requires design_system.json",
  /PLAN\s*\|.*plan\/design_system\.json/.test(protocol),
)

// 3. Primary — PLAN→DESIGN gate language.
check(
  "primary.md gates PLAN→DESIGN on design_system.json existence",
  /design_system\.json/.test(primary) && /gate/i.test(primary),
)
check(
  "primary.md lists plan/design_system.json as written FIRST in PLAN prompt",
  /design_system\.json.*FIRST/i.test(primary) || /written FIRST/i.test(primary),
)
check(
  "primary.md DESIGN prompt template instructs Designer to read design_system.json FIRST",
  /design_system\.json.*FIRST/i.test(primary),
)
check(
  "primary.md CRITIQUE prompt template instructs Critic to read design_system.json",
  /plan\/design_system\.json.*FIRST/i.test(primary),
)

// 4. Designer — read design_system.json before other plan files.
const designerInputs = designer.match(/# Inputs[\s\S]*?# Working directory/)?.[0] ?? ""
check(
  "designer.md input list mentions design_system.json",
  /design_system\.json/.test(designerInputs),
)
const dsLineIdx  = designerInputs.indexOf("design_system.json")
const planJsonIdx = designerInputs.indexOf("design_plan.json")
check(
  "designer.md reads design_system.json BEFORE design_plan.json",
  dsLineIdx > -1 && planJsonIdx > -1 && dsLineIdx < planJsonIdx,
  `dsLineIdx=${dsLineIdx} < planJsonIdx=${planJsonIdx}`,
)

// 5. Critic — read design_system.json in inputs.
const criticInputs = critic.match(/# Inputs[\s\S]*?# Working directory/)?.[0] ?? ""
check(
  "critic.md input list mentions design_system.json",
  /design_system\.json/.test(criticInputs),
)
check(
  "critic.md adds system_consistency dimension",
  /system_consistency/.test(critic),
)
check(
  "critic.md adds 4.5 System consistency gate section",
  /## 4\.5 System consistency gate/.test(critic),
)
check(
  "critic.md threshold table includes system_consistency: 4 in score_thresholds",
  /"system_consistency":\s*4/.test(critic),
)

// 6. opencode.json permission allow-listing for artifact_lint.
const cfg = JSON.parse(config) as { permission?: { artifact_lint?: string } }
check(
  "opencode.json permission.artifact_lint = allow",
  cfg.permission?.artifact_lint === "allow",
)

// 7. critic-rubric skill lists system_consistency + new hard-fail rules.
const rubric = read(".opencode/skills/critic-rubric/SKILL.md")
check(
  "critic-rubric SKILL includes `system_consistency` dimension row",
  /\| `system_consistency`/.test(rubric),
)
check(
  "critic-rubric SKILL adds hard-fail rule 8 / 9 (design_system + drift)",
  /plan\/design_system\.json/.test(rubric) && /system_consistency\s*<\s*4/.test(rubric),
)

// 8. system_consistency hard-fail threshold must say `< 4` consistently across
// every prompt + skill. A stale `< 3` line has bitten us before — guard
// against it returning. We require: at least one mention of
// `system_consistency` paired with `< 4` AND no `system_consistency ... < 3`
// (or `< 3 ... system_consistency`) within a short window.
const LT_4_NEAR_DIM =
  /system_consistency[\s\S]{0,120}<\s*4|<\s*4[\s\S]{0,120}system_consistency/i
const STALE_LT_3_NEAR_DIM =
  /system_consistency[\s\S]{0,120}<\s*3\b|<\s*3\b[\s\S]{0,120}system_consistency/i
for (const [label, src] of [
  ["protocol SKILL", protocol],
  ["critic-rubric SKILL", rubric],
  ["design-critic.md", critic],
  ["design-primary.md", primary],
] as const) {
  check(
    `${label}: system_consistency hard-fail threshold says '< 4' (not stale '< 3')`,
    LT_4_NEAR_DIM.test(src) && !STALE_LT_3_NEAR_DIM.test(src),
  )
}

if (process.exitCode) {
  console.error("\n✘ validate_planner_handoff failed")
  process.exit(process.exitCode)
} else {
  console.log("\n✔ validate_planner_handoff passed (all assertions held)")
}
