#!/usr/bin/env tsx
/**
 * validate_bus_communication.ts
 *
 * End-to-end test of every legitimate inter-agent communication path on the
 * design-harness JSONL bus. Simulates one full happy-path run + one fail-then-
 * revise round + the Planner → all broadcast (plan_amendment) pattern.
 *
 * Coverage:
 *   1. Sender / recipient assertion (canonical names; `all` rejected as sender).
 *   2. Every canonical message type round-trips through post→read with correct
 *      filtering by recipient, type, minRound, sinceMessageId.
 *   3. Critic → Primary → Designer revision routing: Critic posts
 *      critique_fail with patchList; Primary reads it; Primary posts
 *      revision_request to Designer; Designer reads it and finds the
 *      patchList (preserved across the bus).
 *   4. Planner → all broadcast (plan_amendment): both Designer and Critic see
 *      the message via their per-recipient reads (`to: "all"` fall-through).
 *   5. plan_clarification (Designer → Primary) is observed by Primary.
 *   6. research_followup (Planner → Primary) is observed by Primary.
 *   7. Negative: malformed patchList (non-array JSON, malformed JSON) is
 *      rejected at post time.
 *   8. Negative: non-canonical `to` is rejected.
 *
 * This is a documentation-grade contract test: it ensures the bus enforces the
 * routing rules the agent prompts and the protocol skill rely on. If any
 * legitimate path breaks, the test fails before users ever see it in TUI.
 */

import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, "..")
process.chdir(ROOT)
// Bus-communication test artifacts live under outputs/_tests/buscomms/runs/
// so they never collide with — or clutter — real production runs.
process.env.DESIGN_OUTPUTS_ROOT =
  process.env.DESIGN_OUTPUTS_ROOT ?? "outputs/_tests/buscomms"
const TOOL_DIR = path.join(ROOT, ".opencode", "tools")

type Tool = {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx?: unknown): Promise<unknown>
}

async function loadNamed(file: string, name: string): Promise<Tool> {
  const mod = (await import(path.join(TOOL_DIR, file))) as Record<string, Tool>
  if (!mod[name]) throw new Error(`Tool ${file} has no export '${name}'`)
  return mod[name]
}

const busPost = await loadNamed("design_bus.ts", "post")
const busRead = await loadNamed("design_bus.ts", "read")
const runInit = (await import(path.join(TOOL_DIR, "run_init.ts"))).default as Tool

const RUNS_ROOT = path.resolve(".design-harness", "runs")
const OUTPUTS_ROOT = path.resolve(process.env.DESIGN_OUTPUTS_ROOT!)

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

async function newRun(): Promise<string> {
  const runId = `buscomms-${Date.now()}-${randomUUID().slice(0, 8)}`
  await runInit.execute({ brief: "validate_bus_communication", runIdOverride: runId })
  return runId
}

async function clean(runId: string) {
  // run_init scaffolds BOTH the harness run dir and the outputs dir; clean
  // up both so the test doesn't pile up empty outputs/_tests/buscomms/runs/
  // <runId>/ shells.
  await fs.rm(path.join(RUNS_ROOT, runId), { recursive: true, force: true })
  await fs.rm(path.join(OUTPUTS_ROOT, "runs", runId), { recursive: true, force: true })
}

type PostOk = { ok: true; messageId: string; warnings: string[] }
type ReadOk = {
  ok: true
  count: number
  messages: Array<{
    messageId: string
    from: string
    to: string
    type: string
    round?: number
    summary: string
    patchList?: unknown
    artifactRefs?: string[]
  }>
}

async function post(args: Record<string, unknown>): Promise<PostOk> {
  return JSON.parse((await busPost.execute(args)) as string) as PostOk
}

async function read(args: Record<string, unknown>): Promise<ReadOk> {
  return JSON.parse((await busRead.execute(args)) as string) as ReadOk
}

async function postShouldThrow(
  args: Record<string, unknown>,
  match: RegExp,
): Promise<boolean> {
  try {
    await busPost.execute(args)
    return false
  } catch (e) {
    return match.test((e as Error).message)
  }
}

// =========================================================================
// TEST 1 — Happy path: every subagent posts a *_done to Primary; Primary
// reads each one with type filtering.
// =========================================================================
{
  const runId = await newRun()

  // research_done → Primary
  await post({
    runId,
    from: "design-research",
    to: "design-primary",
    type: "research_done",
    phase: "RESEARCH",
    severity: "low",
    round: 1,
    summary: "evidence + brand_lock + 5 assets written",
    artifactRefs: ["research/evidence.json", "research/brand_lock.md", "research/assets/manifest.json"],
    requestedAction: "Proceed to PLAN.",
  })

  // plan_done → Primary
  await post({
    runId,
    from: "design-planner",
    to: "design-primary",
    type: "plan_done",
    phase: "PLAN",
    severity: "low",
    round: 1,
    summary: "design_system.json + 4 plan files written",
    artifactRefs: [
      "plan/design_system.json",
      "plan/design_plan.json",
      "plan/acceptance_criteria.md",
      "plan/task_breakdown.md",
      "plan/deliverable_manifest.json",
    ],
    requestedAction: "Proceed to DESIGN.",
  })

  // design_done → Primary
  await post({
    runId,
    from: "design-designer",
    to: "design-primary",
    type: "design_done",
    phase: "DESIGN",
    severity: "low",
    round: 1,
    summary: "11 PNGs + gallery + lint clean",
    artifactRefs: ["artifacts/artifact-manifest.json", "artifacts/00-gallery.html"],
    requestedAction: "Proceed to CRITIQUE.",
  })

  // critique_pass → Primary
  await post({
    runId,
    from: "design-critic",
    to: "design-primary",
    type: "critique_pass",
    phase: "CRITIQUE",
    severity: "low",
    round: 1,
    summary: "verdict pass; all thresholds met",
    artifactRefs: ["review/critique_round_1.json", "review/critique_round_1.md"],
    requestedAction: "Proceed to PACKAGE",
  })

  // Primary reads each type filter independently.
  const research = await read({ runId, agent: "design-primary", type: "research_done" })
  check("TEST 1: Primary reads exactly 1 research_done", research.count === 1)
  check("TEST 1: research_done has 3 artifactRefs",
    (research.messages[0].artifactRefs ?? []).length === 3)

  const plan = await read({ runId, agent: "design-primary", type: "plan_done" })
  check("TEST 1: Primary reads exactly 1 plan_done", plan.count === 1)
  check("TEST 1: plan_done lists design_system.json first",
    (plan.messages[0].artifactRefs ?? [])[0] === "plan/design_system.json")

  const design = await read({ runId, agent: "design-primary", type: "design_done" })
  check("TEST 1: Primary reads exactly 1 design_done", design.count === 1)

  const pass = await read({ runId, agent: "design-primary", type: "critique_pass" })
  check("TEST 1: Primary reads exactly 1 critique_pass", pass.count === 1)

  // Primary reads ALL its inbox (no type filter); should see all 4.
  const inbox = await read({ runId, agent: "design-primary" })
  check("TEST 1: Primary inbox has 4 messages total",
    inbox.count === 4,
    `got ${inbox.count}`)

  // Negative: subagent inboxes should be empty (nothing addressed to them).
  for (const a of ["design-research", "design-planner", "design-designer", "design-critic"]) {
    const inb = await read({ runId, agent: a })
    check(`TEST 1: ${a} inbox is empty (0 msgs)`, inb.count === 0, `got ${inb.count}`)
  }

  await clean(runId)
}

// =========================================================================
// TEST 2 — Critic → Primary → Designer revision routing with patchList
// preserved end-to-end (the most critical inter-agent path).
// =========================================================================
{
  const runId = await newRun()

  const patchList = [
    {
      id: "p1",
      kind: "edit_prompt",
      artifact: "artifacts/edits/01-logo-application-poster.png",
      severity: "high",
      issue: "Sidecar prompt omits the primary token 'brand-blue' (#0168b7).",
      fix: "Re-run image_edit; PALETTE: must include 'brand-blue #0168b7'.",
    },
    {
      id: "p2",
      kind: "regenerate_with_provider",
      artifact: "artifacts/edits/02-poster-portrait.png",
      severity: "high",
      current_provider: "gemini-3-pro-image-preview",
      suggested_provider: "gpt-image-2",
      issue: "CJK '上海创智学院' has malformed strokes.",
      fix: "Re-run with provider='gpt-image-2'.",
    },
  ]

  // Step 1: Critic posts critique_fail to Primary with patchList embedded.
  const critic = await post({
    runId,
    from: "design-critic",
    to: "design-primary",
    type: "critique_fail",
    phase: "CRITIQUE",
    severity: "high",
    round: 1,
    summary: "system_consistency < 4 due to missing token citations",
    artifactRefs: ["review/critique_round_1.json"],
    requestedAction: "Apply patch_list; only edit listed artifacts.",
    patchList: JSON.stringify(patchList),
  })
  check("TEST 2: Critic posted critique_fail with messageId", critic.messageId.length > 0)

  // Step 2: Primary reads its inbox (filtered to critique_fail).
  const primary = await read({ runId, agent: "design-primary", type: "critique_fail" })
  check("TEST 2: Primary reads 1 critique_fail", primary.count === 1)
  check("TEST 2: patchList survived bus round-trip as array",
    Array.isArray(primary.messages[0].patchList))
  const ptch = primary.messages[0].patchList as Array<Record<string, unknown>>
  check("TEST 2: patchList has 2 entries", ptch.length === 2)
  check("TEST 2: patchList[0].kind === 'edit_prompt'", ptch[0].kind === "edit_prompt")
  check("TEST 2: patchList[1].kind === 'regenerate_with_provider'",
    ptch[1].kind === "regenerate_with_provider")
  check("TEST 2: patchList[1].suggested_provider preserved",
    ptch[1].suggested_provider === "gpt-image-2")

  // Step 3: Primary posts revision_request to Designer, carrying patchList forward.
  const rev = await post({
    runId,
    from: "design-primary",
    to: "design-designer",
    type: "revision_request",
    phase: "REVISE",
    severity: "high",
    round: 2,
    summary: "Apply 2 patches from round 1",
    artifactRefs: ["review/critique_round_1.json"],
    requestedAction: "Address listed artifacts; bump artifact-manifest revision; re-run lint.",
    patchList: JSON.stringify(patchList),
  })
  check("TEST 2: Primary posted revision_request to Designer", rev.messageId.length > 0)

  // Step 4: Designer reads its inbox; sees the revision_request with patchList.
  const designer = await read({ runId, agent: "design-designer" })
  check("TEST 2: Designer sees 1 message", designer.count === 1)
  check("TEST 2: Designer's message is revision_request",
    designer.messages[0].type === "revision_request")
  check("TEST 2: Designer's revision_request is round 2",
    designer.messages[0].round === 2)
  const dptch = designer.messages[0].patchList as Array<Record<string, unknown>>
  check("TEST 2: Designer received the 2-entry patchList intact",
    Array.isArray(dptch) && dptch.length === 2)

  // Step 5: Negative — Critic must NOT see Primary's revision_request (it's
  // addressed to Designer, not "all", not Critic).
  const criticInbox = await read({ runId, agent: "design-critic" })
  check("TEST 2: Critic inbox is empty (revision_request was for Designer)",
    criticInbox.count === 0)

  await clean(runId)
}

// =========================================================================
// TEST 3 — Planner → all broadcast (plan_amendment): Designer + Critic both
// see it via their per-recipient reads.
// =========================================================================
{
  const runId = await newRun()

  await post({
    runId,
    from: "design-planner",
    to: "all",
    type: "plan_amendment",
    phase: "PLAN",
    severity: "medium",
    round: 1,
    summary: "design_system.palette.tokens[2] renamed 'paper' → 'ivory'",
    artifactRefs: ["plan/design_system.json", "plan/deliverable_manifest.json"],
    requestedAction: "Re-read amended plan; Designer regenerates affected PNGs.",
  })

  // Every recipient (other than Planner itself) should see the broadcast.
  for (const a of ["design-primary", "design-designer", "design-critic", "design-research"]) {
    const inb = await read({ runId, agent: a })
    check(`TEST 3: ${a} sees the plan_amendment broadcast`,
      inb.count === 1 && inb.messages[0].type === "plan_amendment")
  }

  await clean(runId)
}

// =========================================================================
// TEST 4 — Routing requests (research_followup + plan_clarification) reach
// Primary, never the other subagent directly.
// =========================================================================
{
  const runId = await newRun()

  // Designer hits a contradiction; posts plan_clarification to Primary.
  await post({
    runId,
    from: "design-designer",
    to: "design-primary",
    type: "plan_clarification",
    phase: "DESIGN",
    severity: "high",
    round: 1,
    summary: "design_plan.json contradicts brand_lock.md on logo replacement",
    artifactRefs: ["plan/design_plan.json", "research/brand_lock.md"],
    requestedAction: "Re-invoke design-planner for a plan_amendment.",
  })

  // Planner identifies a research gap; posts research_followup to Primary.
  await post({
    runId,
    from: "design-planner",
    to: "design-primary",
    type: "research_followup",
    phase: "PLAN",
    severity: "medium",
    round: 1,
    summary: "missing campus photo references",
    artifactRefs: ["research/assets/manifest.json"],
    requestedAction: "Re-run Research with a targeted scope for campus photos.",
  })

  // Primary sees both routing requests.
  const primaryInbox = await read({ runId, agent: "design-primary" })
  check("TEST 4: Primary inbox has 2 routing requests", primaryInbox.count === 2)
  const types = primaryInbox.messages.map((m) => m.type).sort()
  check("TEST 4: types include plan_clarification + research_followup",
    types.includes("plan_clarification") && types.includes("research_followup"))

  // Planner's research_followup is NOT visible to Research; Designer's
  // plan_clarification is NOT visible to Planner. Subagents talk via Primary only.
  const research = await read({ runId, agent: "design-research" })
  const planner = await read({ runId, agent: "design-planner" })
  check("TEST 4: Research does NOT see Planner's research_followup directly",
    research.count === 0)
  check("TEST 4: Planner does NOT see Designer's plan_clarification directly",
    planner.count === 0)

  await clean(runId)
}

// =========================================================================
// TEST 5 — Round + sinceMessageId filtering (used by Critic for regression
// checks in round 2+).
// =========================================================================
{
  const runId = await newRun()

  const round1 = await post({
    runId,
    from: "design-designer",
    to: "design-primary",
    type: "design_done",
    phase: "DESIGN",
    round: 1,
    summary: "round 1 design_done",
  })
  await post({
    runId,
    from: "design-designer",
    to: "design-primary",
    type: "design_done",
    phase: "DESIGN",
    round: 2,
    summary: "round 2 design_done",
  })

  // minRound filtering: only round ≥ 2 should be visible.
  const r2 = await read({ runId, agent: "design-primary", minRound: 2 })
  check("TEST 5: minRound=2 returns exactly the round-2 message",
    r2.count === 1 && r2.messages[0].round === 2)

  // sinceMessageId: only messages AFTER round1.messageId.
  const since = await read({ runId, agent: "design-primary", sinceMessageId: round1.messageId })
  check("TEST 5: sinceMessageId(round1) returns exactly the round-2 message",
    since.count === 1 && since.messages[0].round === 2)

  await clean(runId)
}

// =========================================================================
// TEST 6 — Negative paths: malformed inputs are rejected at post time.
// =========================================================================
{
  const runId = await newRun()

  check(
    "TEST 6: from='all' is rejected",
    await postShouldThrow(
      {
        runId,
        from: "all",
        to: "design-primary",
        type: "status",
        summary: "should fail",
      },
      /invalid from/i,
    ),
  )

  check(
    "TEST 6: unknown recipient is rejected",
    await postShouldThrow(
      {
        runId,
        from: "design-primary",
        to: "design-imaginary",
        type: "status",
        summary: "should fail",
      },
      /invalid to/i,
    ),
  )

  check(
    "TEST 6: invalid severity is rejected",
    await postShouldThrow(
      {
        runId,
        from: "design-primary",
        to: "design-designer",
        type: "status",
        severity: "EMERGENCY",
        summary: "should fail",
      },
      /invalid severity/i,
    ),
  )

  check(
    "TEST 6: patchList that is not a JSON array is rejected",
    await postShouldThrow(
      {
        runId,
        from: "design-primary",
        to: "design-designer",
        type: "revision_request",
        summary: "should fail",
        patchList: JSON.stringify({ not: "an array" }),
      },
      /patchList must be a JSON array/i,
    ),
  )

  check(
    "TEST 6: patchList that is malformed JSON is rejected",
    await postShouldThrow(
      {
        runId,
        from: "design-primary",
        to: "design-designer",
        type: "revision_request",
        summary: "should fail",
        patchList: "{not-json",
      },
      /not valid JSON/i,
    ),
  )

  await clean(runId)
}

// =========================================================================
// TEST 7 — Server-stamped metadata: ts is ISO-8601, messageId is unique
// across re-posts of identical messages (idempotency contract per protocol §6).
// =========================================================================
{
  const runId = await newRun()

  const a = await post({
    runId,
    from: "design-primary",
    to: "design-designer",
    type: "status",
    summary: "duplicate-test",
  })
  const b = await post({
    runId,
    from: "design-primary",
    to: "design-designer",
    type: "status",
    summary: "duplicate-test",
  })

  check("TEST 7: re-posting an identical message yields a distinct messageId",
    a.messageId !== b.messageId)

  const inbox = await read({ runId, agent: "design-designer" })
  check("TEST 7: both duplicates appear (bus is append-only)",
    inbox.count === 2)

  await clean(runId)
}

if (process.exitCode) {
  console.error("\n✘ validate_bus_communication failed")
  process.exit(process.exitCode)
} else {
  console.log("\n✔ validate_bus_communication passed (all assertions held)")
}
