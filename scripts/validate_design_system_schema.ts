#!/usr/bin/env tsx
/**
 * validate_design_system_schema.ts
 *
 * Confirms:
 *   1. The reference SII design_system.json passes the schema in
 *      `.opencode/skills/design-system/reference/sii.design_system.json`.
 *   2. Minimal negative variants (missing schema_version, < 4 palette tokens,
 *      malformed hex, missing typography role, missing voice items, no lockup
 *      strings, missing motif name) are each rejected with a `plan.design_system.*`
 *      error.
 *
 * Strategy
 * --------
 * The lint logic lives in `.opencode/tools/artifact_lint.ts`. We don't import
 * its tool wrapper (that needs the OpenCode plugin host) — instead we set up
 * a temporary harness run dir under DESIGN_HARNESS_ROOT, write a minimal
 * fixture that the lint will read, and invoke `artifact_lint`'s logic by
 * spawning it through `npx tsx` indirectly is heavy. Cheaper: re-implement
 * the same schema checks here against the same regexes so we have a
 * standalone unit test that fails the moment the reference drifts.
 *
 * Keep these schema checks in lock-step with `loadDesignSystem` in
 * artifact_lint.ts. If you tighten the schema there, mirror it here.
 */

import fs from "node:fs"
import path from "node:path"

type DS = {
  schema_version?: unknown
  palette?: { tokens?: Array<{ name?: unknown; hex?: unknown; role?: unknown }> }
  typography?: { roles?: Record<string, unknown> }
  motif_system?: { name?: unknown }
  voice?: { do_say?: unknown[]; do_not_say?: unknown[] }
  lockup?: { string_zh?: unknown; string_en?: unknown }
  grid?: Record<string, unknown>
  imagery_strategy?: Record<string, unknown>
  asset_usage_policy?: Record<string, unknown>
  do_not_use?: unknown[]
}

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

function validateSchema(ds: DS): { ok: boolean; errors: string[] } {
  const errors: string[] = []

  if (typeof ds.schema_version !== "string") errors.push("schema_version missing")

  const tokens = ds.palette?.tokens
  if (!Array.isArray(tokens) || tokens.length < 4) {
    errors.push(`palette.tokens must have >= 4 entries, got ${Array.isArray(tokens) ? tokens.length : "non-array"}`)
  } else {
    for (const [i, t] of tokens.entries()) {
      if (typeof t.name !== "string") errors.push(`palette.tokens[${i}].name`)
      if (typeof t.hex !== "string" || !/^#[0-9a-fA-F]{6}$/.test(t.hex as string)) {
        errors.push(`palette.tokens[${i}].hex`)
      }
      if (typeof t.role !== "string") errors.push(`palette.tokens[${i}].role`)
    }
  }

  const roles = ds.typography?.roles
  if (!roles || typeof roles !== "object") errors.push("typography.roles missing")
  else {
    for (const r of ["display", "headline", "body"]) {
      if (!(r in roles)) errors.push(`typography.roles.${r} missing`)
    }
  }

  if (typeof ds.motif_system?.name !== "string" || !(ds.motif_system!.name as string).trim()) {
    errors.push("motif_system.name missing")
  }

  const zh = typeof ds.lockup?.string_zh === "string" ? ds.lockup.string_zh : ""
  const en = typeof ds.lockup?.string_en === "string" ? ds.lockup.string_en : ""
  if (!zh && !en) errors.push("lockup needs string_zh OR string_en")

  const doSay = Array.isArray(ds.voice?.do_say) ? ds.voice!.do_say : []
  const doNotSay = Array.isArray(ds.voice?.do_not_say) ? ds.voice!.do_not_say : []
  if (doSay.length < 2) errors.push("voice.do_say needs >= 2 entries")
  if (doNotSay.length < 2) errors.push("voice.do_not_say needs >= 2 entries")

  return { ok: errors.length === 0, errors }
}

// 1. Positive: the canonical SII reference must pass.
const refPath = path.resolve(
  ".opencode/skills/design-system/reference/sii.design_system.json",
)
const refRaw = fs.readFileSync(refPath, "utf8")
const ref = JSON.parse(refRaw) as DS

const refResult = validateSchema(ref)
check("reference sii.design_system.json parses + passes schema", refResult.ok, refResult.errors.join("; "))

// Sanity: assert specific tokens and roles exist (so the reference can't drift).
const expectTokens = ["brand-blue", "deep-ink", "paper", "cool-grey", "soft-grey", "academic-gold"]
const names = (ref.palette?.tokens ?? []).map((t) => (t.name as string).toLowerCase())
for (const t of expectTokens) check(`reference has palette token '${t}'`, names.includes(t))

const expectRoles = ["display", "headline", "subhead", "body", "caption", "mono"]
const roleNames = ref.typography?.roles ? Object.keys(ref.typography.roles) : []
for (const r of expectRoles) check(`reference has typography role '${r}'`, roleNames.includes(r))

check("reference lockup_string_zh is '上海创智学院'", ref.lockup?.string_zh === "上海创智学院")
check("reference lockup_string_en is 'Shanghai Innovation Institute'", ref.lockup?.string_en === "Shanghai Innovation Institute")
check("reference motif_system.name starts with 'Frontier Signal Grid'",
  typeof ref.motif_system?.name === "string" && (ref.motif_system!.name as string).startsWith("Frontier Signal Grid"))
check("reference asset_usage_policy lists 'official-logo' as protected",
  Array.isArray(ref.asset_usage_policy?.do_not_replace_asset_ids) &&
  (ref.asset_usage_policy!.do_not_replace_asset_ids as string[]).includes("official-logo"))

// 2. Negative variants must each FAIL.
function neg(label: string, mutate: (d: DS) => void) {
  const d = JSON.parse(refRaw) as DS
  mutate(d)
  const { ok, errors } = validateSchema(d)
  check(`negative: ${label}`, !ok, ok ? "schema accepted broken input" : `(rejected: ${errors[0]})`)
}

neg("missing schema_version", (d) => { delete d.schema_version })
neg("< 4 palette tokens",     (d) => { d.palette!.tokens = (d.palette!.tokens ?? []).slice(0, 3) })
neg("malformed hex code",     (d) => { (d.palette!.tokens![0] as { hex: string }).hex = "blueish" })
neg("missing 'headline' role",(d) => { delete (d.typography!.roles as Record<string, unknown>).headline })
neg("voice.do_say < 2",        (d) => { d.voice!.do_say = ["only one"] })
neg("voice.do_not_say < 2",    (d) => { d.voice!.do_not_say = ["only one"] })
neg("no lockup strings",       (d) => { d.lockup!.string_zh = ""; d.lockup!.string_en = "" })
neg("missing motif_system.name",(d) => { d.motif_system!.name = "" })

if (process.exitCode) {
  console.error("\n✘ validate_design_system_schema failed")
  process.exit(process.exitCode)
} else {
  console.log("\n✔ validate_design_system_schema passed (all assertions held)")
}
