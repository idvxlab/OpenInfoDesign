#!/usr/bin/env tsx
/**
 * validate_brand_positioning.ts
 *
 * Static contract check that the design harness elicits + threads through the
 * upstream "brand positioning" input — `identity_essence`, `feelings_to_evoke`,
 * `trust_anchors` — at CLARIFY time, and that Research + Planner consume it
 * downstream.
 *
 *   1. design-primary.md §B CLARIFY lists `Identity essence & feelings to
 *      evoke` as critical field #3 with all 5 canonical archetypes + free-form.
 *   2. design-primary.md §B CLARIFY lists `trust_anchors` as critical field #6
 *      with a free-text + `let-research-infer` default.
 *   3. design-primary.md §B declares a MANDATORY ask trigger for field #3
 *      keyed on institution / company / organization keywords.
 *   4. design-primary.md §B documents the `resolvedScope.brand_positioning`
 *      JSON shape that Primary writes via run_init.
 *   5. design-primary.md §C RESEARCH prompt template passes brand_positioning
 *      (identity_essence + feelings_to_evoke + trust_anchors) to Research.
 *   6. design-primary.md §D PLAN prompt template tells Planner to read
 *      brand_positioning + anchor system_thesis / voice / acceptance_criteria.
 *   7. design-planner.md has a "Brand positioning input" section that reads
 *      brief.json::resolvedScope.brand_positioning and maps it into
 *      system_thesis + voice + acceptance_criteria.
 *   8. design-planner.md documents the archetype → derived defaults map.
 *   9. design-research.md reads brief.json::resolvedScope.brand_positioning
 *      and scopes peer-reference selection by feelings_to_evoke.
 *  10. brand-identity SKILL has §0 "Positioning before visual identity"
 *      codifying the upstream principle.
 *  11. design-system SKILL §1 cross-references the positioning principle.
 *  12. design-harness-protocol SKILL §10 mentions brand_positioning as the
 *      upstream input to system_thesis + voice.
 *  13. smoke-test.ts sets brand_positioning in its synthetic resolvedScope so
 *      the smoke run exercises the new field through run_init.
 *  14. Functional check: the archetype-keyword-detection logic correctly
 *      identifies institution / company briefs.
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

const primary  = read(".opencode/agents/design-primary.md")
const planner  = read(".opencode/agents/design-planner.md")
const research = read(".opencode/agents/design-research.md")
const biSkill  = read(".opencode/skills/brand-identity/SKILL.md")
const dsSkill  = read(".opencode/skills/design-system/SKILL.md")
const protocol = read(".opencode/skills/design-harness-protocol/SKILL.md")
const smoke    = read("scripts/smoke-test.ts")

// ---------------------------------------------------------------------------
// 1. Primary §B CLARIFY field #3 = "Identity essence & feelings to evoke".
// ---------------------------------------------------------------------------
const clarifyMatch = primary.match(/## B\. CLARIFY[\s\S]*?(?=##\s+C\.)/)
const clarifySection = clarifyMatch?.[0] ?? ""
check(
  "primary.md §B CLARIFY section is present",
  clarifySection.length > 0,
)
check(
  "primary.md §B field #3 = Identity essence & feelings to evoke",
  /3\.\s+\*\*Identity essence & feelings to evoke\*\*/i.test(clarifySection),
)
for (const archetype of [
  "knowledge-trust",
  "innovation-momentum",
  "warmth-community",
  "authority-permanence",
  "craft-restraint",
  "let-the-system-choose",
]) {
  check(
    `primary.md §B field #3 archetype \`${archetype}\` documented`,
    clarifySection.includes(`\`${archetype}\``),
  )
}
check(
  "primary.md §B field #3 documents the free-form / let-me-type fallback",
  /free-form fallback/i.test(clarifySection) && /let me type/i.test(clarifySection),
)

// ---------------------------------------------------------------------------
// 2. Primary §B CLARIFY field #6 = trust_anchors.
// ---------------------------------------------------------------------------
check(
  "primary.md §B field #6 = trust_anchors",
  /6\.\s+\*\*trust_anchors\*\*/i.test(clarifySection),
)
check(
  "primary.md §B trust_anchors offers `let-research-infer` fallback",
  /`let-research-infer`/.test(clarifySection),
)

// ---------------------------------------------------------------------------
// 3. Primary §B mandatory ask trigger for field #3 (org keywords).
// ---------------------------------------------------------------------------
check(
  "primary.md §B declares Mandatory ask trigger for identity_essence_and_feelings",
  /Mandatory ask trigger for `identity_essence_and_feelings`/i.test(clarifySection),
)
for (const zh of ["机构", "公司", "学校", "学院", "研究院", "研究所", "大学", "实验室", "中心", "协会", "基金会"]) {
  check(
    `primary.md §B mandatory-trigger lists Chinese keyword \`${zh}\``,
    clarifySection.includes(`\`${zh}\``),
  )
}
for (const en of ["institute", "company", "school", "university", "lab", "laboratory", "foundation", "organization", "agency", "society", "association"]) {
  check(
    `primary.md §B mandatory-trigger lists English keyword \`${en}\``,
    clarifySection.includes(`\`${en}\``),
  )
}

// ---------------------------------------------------------------------------
// 4. Primary §B documents resolvedScope.brand_positioning shape.
// ---------------------------------------------------------------------------
check(
  "primary.md §B documents resolvedScope.brand_positioning JSON shape",
  /resolvedScope.*brand_positioning/s.test(clarifySection) &&
    /identity_essence/.test(clarifySection) &&
    /feelings_to_evoke/.test(clarifySection) &&
    /trust_anchors/.test(clarifySection),
)
check(
  "primary.md §B threads brand_positioning through run_init.resolvedScope",
  /run_init/.test(clarifySection) && /brand_positioning/.test(clarifySection),
)
check(
  "primary.md §B default fallback covers brand_positioning defaults",
  /identity_essence_and_feelings.*defaults to.*let-the-system-choose/i.test(clarifySection) &&
    /trust_anchors.*defaults to.*let-research-infer/i.test(clarifySection),
)

// Hard rule "Never ask the user more than 3 questions per turn" still present.
check(
  "primary.md still enforces 'Never ask the user more than 3 questions per turn'",
  /Never ask the user more than 3 questions per turn/.test(primary),
)
check(
  "primary.md §B priority order documents identity_essence_and_feelings first",
  /identity_essence_and_feelings\s*>\s*design_system_preference\s*>\s*trust_anchors/i.test(clarifySection),
)

// ---------------------------------------------------------------------------
// 5. Primary §C RESEARCH prompt passes brand_positioning through.
// ---------------------------------------------------------------------------
const researchPrompt =
  primary.match(/## C\. RESEARCH[\s\S]*?(?=##\s+D\.)/)?.[0] ?? ""
check(
  "primary.md §C RESEARCH prompt passes brand_positioning to Research",
  /Brand positioning/i.test(researchPrompt) &&
    /identity_essence/.test(researchPrompt) &&
    /feelings_to_evoke/.test(researchPrompt) &&
    /trust_anchors/.test(researchPrompt),
)
check(
  "primary.md §C RESEARCH prompt tells Research to scope peer references by feelings",
  /peer references/i.test(researchPrompt) &&
    /feelings_to_evoke/.test(researchPrompt),
)
check(
  "primary.md §C RESEARCH prompt tells Research to flag credibility signals for trust_anchors",
  /credibility\s+signal/i.test(researchPrompt) &&
    /trust_anchors/.test(researchPrompt),
)

// ---------------------------------------------------------------------------
// 6. Primary §D PLAN prompt anchors system_thesis / voice / acceptance in brand_positioning.
// ---------------------------------------------------------------------------
const planPrompt = primary.match(/## D\. PLAN[\s\S]*?(?=##\s+E\.)/)?.[0] ?? ""
check(
  "primary.md §D PLAN prompt tells Planner to read brand_positioning",
  /brand_positioning/.test(planPrompt),
)
check(
  "primary.md §D PLAN prompt anchors system_thesis in identity_essence + feelings_to_evoke",
  /system_thesis/.test(planPrompt) &&
    /identity_essence/.test(planPrompt) &&
    /feelings_to_evoke/.test(planPrompt),
)
check(
  "primary.md §D PLAN prompt maps feelings_to_evoke into voice register / keywords",
  /voice\.register/.test(planPrompt) && /voice\.principle_keywords/.test(planPrompt),
)
check(
  "primary.md §D PLAN prompt cites trust_anchors in system_thesis",
  /trust_anchors/.test(planPrompt) && /system_thesis/.test(planPrompt),
)
check(
  "primary.md §D PLAN prompt requires ≥ 2 acceptance bullets naming feelings_to_evoke",
  /acceptance_criteria.*feelings_to_evoke/s.test(planPrompt),
)

// ---------------------------------------------------------------------------
// 7. Planner has "Brand positioning input" section.
// ---------------------------------------------------------------------------
const plannerPosSection =
  planner.match(/## Brand positioning input[\s\S]*?(?=^## |^# )/m)?.[0] ?? ""
check(
  "planner.md has 'Brand positioning input' section",
  plannerPosSection.length > 0,
)
check(
  "planner.md positioning section reads brief.json::resolvedScope.brand_positioning",
  /resolvedScope\.brand_positioning/.test(plannerPosSection) ||
    /brief\.json::resolvedScope\.brand_positioning/.test(plannerPosSection),
)
check(
  "planner.md anchors system_thesis in identity_essence + feelings_to_evoke",
  /design_system\.json::system_thesis/.test(plannerPosSection) &&
    /identity_essence/.test(plannerPosSection) &&
    /feelings_to_evoke/.test(plannerPosSection),
)
check(
  "planner.md derives voice.register from feelings_to_evoke",
  /voice\.register/.test(plannerPosSection) && /feelings_to_evoke/.test(plannerPosSection),
)
check(
  "planner.md cites trust_anchors verbatim in system_thesis",
  /trust_anchors/.test(plannerPosSection) && /system_thesis/.test(plannerPosSection),
)
check(
  "planner.md requires ≥ 2 acceptance bullets naming chosen feelings",
  /acceptance_criteria\.md/.test(plannerPosSection) &&
    /feelings/.test(plannerPosSection) &&
    /2/.test(plannerPosSection),
)

// 8. Planner has the archetype → defaults map.
check(
  "planner.md documents archetype → derived defaults map",
  /Archetype.*Derived voice register/i.test(plannerPosSection) &&
    /knowledge-trust/.test(plannerPosSection) &&
    /innovation-momentum/.test(plannerPosSection) &&
    /warmth-community/.test(plannerPosSection) &&
    /authority-permanence/.test(plannerPosSection) &&
    /craft-restraint/.test(plannerPosSection),
)

// ---------------------------------------------------------------------------
// 9. Research reads brand_positioning and scopes peer refs by feelings.
// ---------------------------------------------------------------------------
check(
  "research.md reads brief.json::resolvedScope.brand_positioning",
  /resolvedScope\.brand_positioning/.test(research) ||
    /brief\.json::resolvedScope\.brand_positioning/.test(research),
)
check(
  "research.md scopes peer references by feelings_to_evoke",
  /peer-reference selection/i.test(research) &&
    /feelings_to_evoke/.test(research),
)
check(
  "research.md flags credibility signals for trust_anchors",
  /trust_anchors/.test(research) &&
    /(credibility signal|let-research-infer)/.test(research),
)

// ---------------------------------------------------------------------------
// 10. brand-identity SKILL has §0 "Positioning before visual identity".
// ---------------------------------------------------------------------------
check(
  "brand-identity SKILL has §0 'Positioning before visual identity'",
  /## 0\. Positioning before visual identity/i.test(biSkill),
)
check(
  "brand-identity SKILL §0 cites the LLM's three identity questions",
  /Who is it/.test(biSkill) &&
    /What feelings should it evoke/.test(biSkill) &&
    /(remember|trust)/.test(biSkill),
)
check(
  "brand-identity SKILL §0 declares the upstream authoring order (positioning → system)",
  /品牌定位.*核心信息.*视觉语言.*应用场景.*design system/.test(biSkill),
)
check(
  "brand-identity SKILL §0 states 'consistently wrong' principle",
  /consistently wrong/.test(biSkill),
)
check(
  "brand-identity SKILL §0 declares brand_positioning as the captured field",
  /resolvedScope\.brand_positioning/.test(biSkill) &&
    /identity_essence/.test(biSkill) &&
    /feelings_to_evoke/.test(biSkill) &&
    /trust_anchors/.test(biSkill),
)
check(
  "brand-identity SKILL §0 documents domain-specific feeling palettes",
  /Domain-specific feeling palettes/i.test(biSkill),
)

// ---------------------------------------------------------------------------
// 11. design-system SKILL §1 cross-references positioning principle.
// ---------------------------------------------------------------------------
check(
  "design-system SKILL §1 cross-references brand-identity SKILL §0",
  /brand-identity.*SKILL.*§\s*0/i.test(dsSkill),
)
check(
  "design-system SKILL §1 states 'Positioning is upstream of this file'",
  /Positioning is upstream of this file/i.test(dsSkill),
)

// ---------------------------------------------------------------------------
// 12. protocol SKILL §10 mentions brand_positioning is upstream.
// ---------------------------------------------------------------------------
check(
  "protocol SKILL §10 mentions brand_positioning is upstream of system_thesis + voice",
  /brand_positioning/.test(protocol) && /upstream/.test(protocol),
)
check(
  "protocol SKILL §10 cross-references brand-identity SKILL §0",
  /brand-identity.*SKILL.*§\s*0/i.test(protocol),
)

// ---------------------------------------------------------------------------
// 13. smoke-test.ts sets brand_positioning in synthetic resolvedScope.
// ---------------------------------------------------------------------------
check(
  "smoke-test.ts includes brand_positioning in synthetic resolvedScope",
  /brand_positioning\s*:/.test(smoke),
)
check(
  "smoke-test.ts brand_positioning.identity_essence is set",
  /identity_essence\s*:\s*"[a-z-]+"/.test(smoke),
)
check(
  "smoke-test.ts brand_positioning.feelings_to_evoke is an array",
  /feelings_to_evoke\s*:\s*\[/.test(smoke),
)
check(
  "smoke-test.ts brand_positioning.trust_anchors is set",
  /trust_anchors\s*:\s*"[a-z-]+"/.test(smoke),
)

// ---------------------------------------------------------------------------
// 14. Functional check: institution-keyword detection logic.
// ---------------------------------------------------------------------------

// Mirror the literal substring rule documented in primary.md §B.
const ORG_KEYWORDS_ZH = ["机构", "公司", "学校", "学院", "研究院", "研究所", "大学", "实验室", "中心", "协会", "基金会"]
const ORG_KEYWORDS_EN = ["institute", "company", "school", "university", "lab", "laboratory", "foundation", "organization", "agency", "society", "association"]
function isOrganizationBrief(brief: string): boolean {
  for (const k of ORG_KEYWORDS_ZH) if (brief.includes(k)) return true
  const lower = brief.toLowerCase()
  for (const k of ORG_KEYWORDS_EN) if (lower.includes(k)) return true
  return false
}

check(
  "detection matches the repro prompt (上海创智学院 - includes 学院)",
  isOrganizationBrief("请为上海创智学院做一套品牌形象设计，请使用专业美观合适的 design system"),
)
check(
  "detection matches a tech company brief (English)",
  isOrganizationBrief("Brand identity for a developer tools company"),
)
check(
  "detection matches a research lab brief",
  isOrganizationBrief("Design materials for the Stanford AI Lab"),
)
check(
  "detection matches an NGO foundation brief (Chinese)",
  isOrganizationBrief("为某文化基金会设计一组海报"),
)
check(
  "detection returns false for a one-off poster brief (no org keywords)",
  !isOrganizationBrief("Make me a single poster for my birthday party"),
)
check(
  "detection returns false for a personal portfolio brief (no org keywords)",
  !isOrganizationBrief("Design a portfolio cover for me"),
)

if (process.exitCode) {
  console.error("\n✘ validate_brand_positioning failed")
  process.exit(process.exitCode)
} else {
  console.log("\n✔ validate_brand_positioning passed (all assertions held)")
}
