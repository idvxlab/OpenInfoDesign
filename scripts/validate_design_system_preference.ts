#!/usr/bin/env tsx
/**
 * validate_design_system_preference.ts
 *
 * Static contract check for the design_system_preference CLARIFY flow:
 *
 *   1. design-primary.md §B CLARIFY enumerates `design_system_preference` as a
 *      5th critical field with all 3 canonical options + free-form fallback.
 *   2. design-primary.md states the CLARIFY ask is MANDATORY when the brief
 *      contains design-system signals (`design system` / `设计系统` /
 *      `品牌系统` / `VI` / `视觉识别`) OR matches a known reference target.
 *   3. design-primary.md instructs to pass the answer through to `run_init`'s
 *      `resolvedScope` arg.
 *   4. design-planner.md reads `resolvedScope.design_system_preference` and
 *      branches on all 3 values.
 *   5. design-planner.md describes `use_reference` → copy reference, rewrite
 *      runId, add `derived_from.reference`.
 *   6. The bundled SII reference exists at the expected path and matches the
 *      target-name lookup (case-insensitive substring of 上海创智学院 /
 *      创智学院 / shanghai innovation institute).
 *   7. The design-system SKILL §9 documents the preference flow + known-
 *      reference target map.
 *   8. sii.README.md documents the preference flow.
 *   9. design-harness-protocol SKILL §10 mentions design_system_preference.
 *  10. smoke-test.ts sets `design_system_preference` in its synthetic brief
 *      so the smoke run exercises the new field.
 */

import fs from "node:fs"
import path from "node:path"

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

const primary  = read(".opencode/agents/design-primary.md")
const planner  = read(".opencode/agents/design-planner.md")
const dsSkill  = read(".opencode/skills/design-system/SKILL.md")
const dsReadme = read(".opencode/skills/design-system/reference/sii.README.md")
const protocol = read(".opencode/skills/design-harness-protocol/SKILL.md")
const smoke    = read("scripts/smoke-test.ts")

// ---------------------------------------------------------------------------
// 1. Primary.md §B CLARIFY enumerates design_system_preference + 3 options.
// ---------------------------------------------------------------------------
const clarifyMatch = primary.match(/## B\. CLARIFY[\s\S]*?(?=##\s+C\.)/)
const clarifySection = clarifyMatch?.[0] ?? ""
check(
  "primary.md §B CLARIFY section is present",
  clarifySection.length > 0,
)
check(
  "primary.md §B lists `design_system_preference` as 5th critical field",
  /5\.\s+\*\*design_system_preference\*\*/.test(clarifySection),
)
check(
  "primary.md §B option `use_reference` documented",
  /`use_reference`/.test(clarifySection),
)
check(
  "primary.md §B option `derive_new` documented",
  /`derive_new`/.test(clarifySection),
)
check(
  "primary.md §B option `let_system_choose` documented",
  /`let_system_choose`/.test(clarifySection),
)
check(
  "primary.md §B documents free-form / let-me-type fallback for the new field",
  /free-form fallback/i.test(clarifySection) && /let me type/i.test(clarifySection),
)

// ---------------------------------------------------------------------------
// 2. Primary.md mandates the ask when signals fire / target matches reference.
// ---------------------------------------------------------------------------
check(
  "primary.md §B declares a Mandatory ask trigger for design_system_preference",
  /Mandatory ask trigger/i.test(clarifySection) &&
    /design_system_preference/.test(clarifySection),
)
check(
  "primary.md §B cites the literal design-system signal phrases",
  /design system/i.test(clarifySection) &&
    /设计系统/.test(clarifySection) &&
    /品牌系统/.test(clarifySection) &&
    /VI/.test(clarifySection) &&
    /视觉识别/.test(clarifySection),
)
check(
  "primary.md §B cites the known-reference target map (上海创智学院 / SII)",
  /上海创智学院/.test(clarifySection) &&
    /shanghai innovation institute/i.test(clarifySection) &&
    /sii\.design_system\.json/.test(clarifySection),
)
check(
  "primary.md §B clarifies the trigger overrides the ambiguity rule for this field",
  /overrides the .*ask only if ambiguous.* rule/i.test(clarifySection),
)
check(
  "primary.md §B keeps the 3-questions-per-turn cap intact",
  /3-questions-per-turn cap stays/i.test(clarifySection),
)

// ---------------------------------------------------------------------------
// 3. Primary.md instructs to pass answer through to run_init.resolvedScope.
// ---------------------------------------------------------------------------
check(
  "primary.md §B threads the answer through run_init.resolvedScope",
  /run_init/.test(clarifySection) &&
    /resolvedScope/.test(clarifySection) &&
    /design_system_preference/.test(clarifySection),
)
check(
  "primary.md §B describes default fallback (let_system_choose)",
  /defaults? to .*let_system_choose/i.test(clarifySection),
)

// Hard rule "Never ask the user more than 3 questions per turn" still present.
check(
  "primary.md still enforces 'Never ask the user more than 3 questions per turn'",
  /Never ask the user more than 3 questions per turn/.test(primary),
)

// ---------------------------------------------------------------------------
// 4. Planner.md reads resolvedScope.design_system_preference and branches.
// ---------------------------------------------------------------------------
check(
  "planner.md reads brief.json::resolvedScope.design_system_preference",
  /brief\.json::resolvedScope\.design_system_preference/.test(planner) ||
    /resolvedScope\.design_system_preference/.test(planner),
)
const plannerModeSection =
  planner.match(/## Design-system authoring mode[\s\S]*?(?=^# |^## )/m)?.[0] ?? ""
check(
  "planner.md has a 'Design-system authoring mode' section",
  plannerModeSection.length > 0,
)
check(
  "planner.md branches on `use_reference`",
  /`use_reference`/.test(plannerModeSection),
)
check(
  "planner.md branches on `derive_new`",
  /`derive_new`/.test(plannerModeSection),
)
check(
  "planner.md branches on `let_system_choose`",
  /`let_system_choose`/.test(plannerModeSection),
)

// ---------------------------------------------------------------------------
// 5. Planner.md describes use_reference behaviour in full.
// ---------------------------------------------------------------------------
check(
  "planner.md `use_reference` branch says COPY the reference verbatim",
  /COPY the reference/i.test(plannerModeSection) ||
    /copy.*reference.*verbatim/i.test(plannerModeSection),
)
check(
  "planner.md `use_reference` branch says rewrite the runId field",
  /Rewrite the `runId`/i.test(plannerModeSection) ||
    /rewrite.*runId/i.test(plannerModeSection),
)
check(
  "planner.md `use_reference` branch adds `derived_from.reference`",
  /derived_from\.reference/.test(plannerModeSection),
)
check(
  "planner.md `use_reference` lists the SII reference file path",
  /sii\.design_system\.json/.test(plannerModeSection),
)
check(
  "planner.md `use_reference` describes fallback when target does not match",
  /fall back to .*derive_new/i.test(plannerModeSection),
)
check(
  "planner.md `let_system_choose` requires rationale in task_breakdown.md",
  /task_breakdown\.md/.test(plannerModeSection) &&
    /rationale/i.test(plannerModeSection),
)

// ---------------------------------------------------------------------------
// 6. SII reference is correctly identified by the lookup logic.
// ---------------------------------------------------------------------------
const sii_path = ".opencode/skills/design-system/reference/sii.design_system.json"
check(
  "SII reference design_system.json exists on disk",
  fs.existsSync(sii_path),
)

// Reproduce the literal target-lookup logic exactly as documented in
// primary.md / planner.md, then assert it picks the SII reference for the
// canonical user prompt and returns null for non-SII briefs.
function lookupReferenceForTarget(target: string): string | null {
  const SII_REF = ".opencode/skills/design-system/reference/sii.design_system.json"
  if (
    target.includes("上海创智学院") ||
    target.includes("创智学院") ||
    target.toLowerCase().includes("shanghai innovation institute")
  ) {
    return SII_REF
  }
  return null
}

check(
  "lookup matches the original repro prompt (上海创智学院 + design system)",
  lookupReferenceForTarget("请为上海创智学院做一套品牌形象设计，请使用专业美观合适的 design system") === sii_path,
)
check(
  "lookup matches the short Chinese form (创智学院)",
  lookupReferenceForTarget("创智学院 brand refresh") === sii_path,
)
check(
  "lookup matches the English form (case-insensitive)",
  lookupReferenceForTarget("Brand identity for Shanghai Innovation Institute") === sii_path,
)
check(
  "lookup returns null for unrelated targets (no false positive)",
  lookupReferenceForTarget("Brand identity for Beijing University of Posts and Telecom") === null,
)

// Also assert the SII reference file itself loads as JSON + has the expected
// structural fields (lightweight; the real schema validator covers more).
type Token = { name?: string; hex?: string; role?: string }
type SiiRef = { palette?: { tokens?: Token[] }; lockup?: { string_zh?: string; string_en?: string } }
const sii = JSON.parse(read(sii_path)) as SiiRef
check(
  "SII reference has ≥ 4 palette tokens",
  Array.isArray(sii.palette?.tokens) && (sii.palette?.tokens?.length ?? 0) >= 4,
)
check(
  "SII reference lockup matches the documented target strings",
  sii.lockup?.string_zh === "上海创智学院" &&
    sii.lockup?.string_en === "Shanghai Innovation Institute",
)

// ---------------------------------------------------------------------------
// 7. design-system SKILL §9 documents the preference flow + lookup table.
// ---------------------------------------------------------------------------
check(
  "design-system SKILL §9.1 documents the preference flow",
  /### 9\.1 Preference flow/.test(dsSkill),
)
check(
  "design-system SKILL §9.1 lists all 3 canonical preference values",
  /`use_reference`/.test(dsSkill) &&
    /`derive_new`/.test(dsSkill) &&
    /`let_system_choose`/.test(dsSkill),
)
check(
  "design-system SKILL §9.2 documents the known-reference target map",
  /### 9\.2 Known-reference target map/.test(dsSkill) &&
    /sii\.design_system\.json/.test(dsSkill) &&
    /上海创智学院/.test(dsSkill),
)
check(
  "design-system SKILL §9.1 cites Primary's mandatory CLARIFY trigger",
  /Primary MUST include the `design_system_preference` question/.test(dsSkill),
)

// ---------------------------------------------------------------------------
// 8. sii.README.md documents the preference flow.
// ---------------------------------------------------------------------------
check(
  "sii.README.md documents the preference flow",
  /Preference flow/i.test(dsReadme) && /design_system_preference/.test(dsReadme),
)
check(
  "sii.README.md cites the 3 canonical preference values",
  /`use_reference`/.test(dsReadme) &&
    /`derive_new`/.test(dsReadme) &&
    /`let_system_choose`/.test(dsReadme),
)

// ---------------------------------------------------------------------------
// 9. design-harness-protocol SKILL §10 mentions design_system_preference.
// ---------------------------------------------------------------------------
check(
  "protocol SKILL §10 mentions design_system_preference",
  /design_system_preference/.test(protocol),
)
check(
  "protocol SKILL §10 cross-references design-system SKILL §9",
  /design-system.*SKILL.*§\s*9/.test(protocol),
)

// ---------------------------------------------------------------------------
// 10. smoke-test.ts sets design_system_preference in its synthetic brief.
// ---------------------------------------------------------------------------
check(
  "smoke-test.ts sets design_system_preference: 'let_system_choose' in its synthetic resolvedScope",
  /design_system_preference\s*:\s*"let_system_choose"/.test(smoke),
)

if (process.exitCode) {
  console.error("\n✘ validate_design_system_preference failed")
  process.exit(process.exitCode)
} else {
  console.log("\n✔ validate_design_system_preference passed (all assertions held)")
}
