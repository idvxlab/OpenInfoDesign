# Reference design system: 上海创智学院 / Shanghai Innovation Institute

This directory contains a fully-formed `design_system.json` for the brief
**"请为创智学院做一套品牌形象设计"**. Use it as a structural template for new
runs; do not reuse the content for unrelated briefs.

## Files

- `sii.design_system.json` — a schema-valid `design_system.json` rendered from
  a real run (`outputs/runs/2026-05-18T23-42-00-423Z/final/`). It passes every
  `artifact_lint` check on the design-system contract and would pass Critic's
  `system_consistency` threshold if Designer cited its tokens.

## Crucial example assets (SII-only)

The reference is grounded in concrete, citation-backed evidence about
上海创智学院. These assets only apply to SII briefs:

| Asset id                       | Kind         | Source                                                                 | Use                                                                 |
| ------------------------------ | ------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `official-logo`                | logo         | https://www.sii.edu.cn/main.htm (page header screenshot, cropped)      | Protected mark. Passed to `image_edit` whenever the lockup appears. |
| `official-logo-page-screenshot`| application  | Same page, wider crop                                                  | Protected; secondary geometry confirmation.                         |
| `official-home-hero-campus`    | campus       | sii.edu.cn home banner                                                 | Editable campus reference; supports environmental compositions.     |
| `official-campus-list-banner`  | campus       | sii.edu.cn `xygk/list.htm` banner                                      | Campus context for the 「学院概况」 surface.                            |
| `official-event-application`   | application  | sii.edu.cn article image                                               | Event / open day reference.                                         |

Re-download these via `research_asset_fetch` at the start of any SII run; the
reference design system marks `do_not_replace_asset_ids` for the first two.

## Preference flow (`design_system_preference`)

At CLARIFY time, `design-primary` asks the user how Planner should build the
design system. The answer is persisted at
`brief.json::resolvedScope.design_system_preference` and Planner branches:

- `use_reference` — for a brief whose target matches the SII substrings
  (`上海创智学院`, `创智学院`, or `shanghai innovation institute` — case-insensitive),
  Planner copies this file (`sii.design_system.json`) verbatim into
  `plan/design_system.json`, rewrites the `runId` field, and adds
  `derived_from.reference: ".opencode/skills/design-system/reference/sii.design_system.json"`.
  No re-derivation from research happens — the reference is the authority.
- `derive_new` — Planner synthesizes a brand-new design system from research,
  ignoring this reference.
- `let_system_choose` (or absent) — Planner picks whichever fits the brief
  better and notes the choice + rationale in `task_breakdown.md`.

Primary's CLARIFY phase MUST include the preference question whenever the
brief literally mentions a design-system signal (`design system`,
`设计系统`, `品牌系统`, `VI`, `视觉识别`) OR the target maps to a known
reference (today: only the SII mapping above). See
`.opencode/skills/design-system/SKILL.md` §9.1–9.2 and `design-primary.md` §B.

## How to apply this template to a different brief

The shape is reusable; the content is not. For a non-SII brief:

1. Keep all top-level keys and the schema shape (palette tokens, typography
   roles, grid sizes, motif structure, voice, lockup, etc.).
2. Re-derive every value from the new run's `research/evidence.json` and
   `research/brand_lock.md`. In particular replace:
   - `palette.tokens` — pull the primary hex from the new target's official
     CSS / wordmark; replace ink / paper / accent with hues that pair well.
   - `typography.roles` — choose the CJK family first (when applicable),
     then a Latin companion with matching x-height.
   - `motif_system.name` and `description` — invent a new auxiliary language
     grounded in the new target's domain (a city brand, a film festival, a
     research institute will all need different motifs).
   - `voice.do_say` / `do_not_say` — use the new target's actual official
     phrasing; drop SII-specific clichés.
   - `lockup.string_zh` / `string_en` — the new target's exact official name.
   - `asset_usage_policy.do_not_replace_asset_ids` — the new target's
     protected research-asset ids.
   - `do_not_use` — keep the universal AI clichés (`AI brain`, `Lorem ipsum`,
     etc.) and add anything specific to the new target's competitive context
     (e.g. avoid evoking peer institutions).
3. Bump `runId` to the new run id.
4. Run `artifact_lint` early in DESIGN to confirm the new system passes the
   `plan.design_system.schema` check.

## Why these specific token names

The token names in the SII reference are deliberate:

- `brand-blue`, `deep-ink`, `paper`, `cool-grey`, `soft-grey`, `academic-gold`
- These names show up VERBATIM in Designer's `image_edit` / `image_generate`
  prompts. The lint scrapes the prompt for the token name OR the hex code.
- Use names that are both meaningful (a Designer can pick them up at a glance)
  and stable (they survive a `plan_amendment` without churn).

## What this reference does NOT cover

- The full deliverable manifest (the 12 PNGs + gallery). That lives in
  `outputs/runs/2026-05-18T23-42-00-423Z/final/plan/deliverable_manifest.json` and
  references this system's tokens via `required_tokens` per deliverable.
- The PNG outputs themselves. Browse
  `outputs/runs/2026-05-18T23-42-00-423Z/final/artifacts/edits/` to see how the
  system gets translated into pixels.
- The Designer prompts. See sidecar `.png.json` files next to every PNG for
  the exact prompt that cited these tokens.

## Verifying this reference

Validate the schema against `artifact_lint`'s loader:

```sh
npx tsx scripts/validate_design_system_schema.ts
```

The validation script confirms the reference passes the schema and that a
minimal negative variant (missing a required field) is rejected.
