---
name: design-harness-protocol
description: Canonical inter-agent message protocol, run directory layout, hand-off contracts and revision-loop rules for the AI Design Agent Harness. Every agent must load this skill before doing any work.
license: MIT
metadata:
  audience: design-primary, design-research, design-planner, design-designer, design-critic
  workflow: ai-design-harness
---

# Design Harness Protocol

This skill defines **how the five agents communicate**. If you are an agent in this harness and you have not loaded this skill, stop and load it.

## 1. Run directory layout

For a given `runId`, the canonical layout is:

```
.design-harness/runs/<runId>/      # per-run scratch space
├── brief.json                     # written by run_init, mirrors the user brief + resolved scope
├── bus.jsonl                      # append-only message bus (one JSON record per line)
├── research/
│   ├── evidence.json              # structured findings
│   ├── research.md                # human-readable summary
│   ├── brand_lock.md              # do-not-duplicate rules
│   └── assets/                    # downloaded reference images for image_edit
│       ├── manifest.json          # {id, file, kind, do_not_replace, allowed_for_edit, ...}
│       ├── official-logo.png      # protected; Designer MUST NOT regenerate
│       ├── campus-1.jpg           # editable reference photo
│       └── ...
├── plan/
│   ├── design_system.json          # must-use design contract (palette tokens, type roles, grid, motif, voice, lockup)
│   ├── design_plan.json
│   ├── acceptance_criteria.md
│   ├── task_breakdown.md
│   └── deliverable_manifest.json   # min_items total (default ≥ 11 = 10 PNGs + 1 gallery; user-specified quantity runs may be fewer); per-deliverable token allocations
├── artifacts/                      # Designer-owned; the curated PNG image set
│   ├── 00-gallery.html             # the ONLY HTML deliverable (self-contained)
│   ├── generated-images/           # output of image_generate (LATEST revision)
│   │   ├── 02-campaign-poster-zh.png + .png.json
│   │   └── ...
│   ├── edits/                      # output of image_edit (LATEST revision; uses Research references)
│   │   ├── 01-logo-application-poster.png + .png.json
│   │   └── ...
│   ├── _revisions/                 # auto-archived prior-round PNGs (do NOT write here directly)
│   │   ├── r1/edits/01-logo-application-poster.png + .png.json
│   │   ├── r1/generated-images/02-campaign-poster-zh.png + .png.json
│   │   └── ...                     # one r<N>/ subtree per superseded round
│   └── artifact-manifest.json
└── review/
    ├── critique_round_1.json
    ├── critique_round_1.md
    ├── critique_round_2.json
    └── critique_round_2.md

outputs/runs/<runId>/final/        # shippable deliverable set written by export_package
├── 00-index.html                  # embeds thumbnails inline; links 00-gallery.html; lists _revisions
├── 00-brief.json
├── package-manifest.json          # includes archived_revision_rounds map
├── 11-technical-notes.md          # includes "Revision history" section
├── research/  plan/  artifacts/  review/    # artifacts/ carries _revisions/ along
└── bus.jsonl

outputs/_tests/<category>/runs/<runId>/   # test-script outputs (smoke/, live-probe/, validate-image-tools/, buscomms/, endpoint-tests/) — kept off the top-level outputs/runs/ listing
```

The headline deliverable is the **curated PNG image set + 00-gallery.html**. There are no SVGs, no per-deliverable HTML pages, and no separate `color-tokens.json` / `typography.md` / `copywriting.md` — copy is baked into the rendered PNG via the `image_edit` / `image_generate` prompt.

Files are the **source of truth**. The bus is the **signal layer** that says "I'm done, please look here".

### Two design contracts (do not conflate)

- `research/brand_lock.md` — **do-not-duplicate** contract. Research-owned, citation-backed. Lists what already exists in the official identity and must not be replaced.
- `plan/design_system.json` — **must-use** contract. Planner-owned, derived from `brand_lock.md` + `evidence.json` + `brief.json`. Lists the palette tokens, typography stacks + roles, grid, motif, voice, lockup, imagery, and asset usage policy that EVERY deliverable in the run must share. This is the single source of truth Designer + Critic + `artifact_lint` anchor on.

No design starts until `design_system.json` exists, parses, and passes schema validation. This is enforced by Primary's PLAN→DESIGN gate and by `artifact_lint`.

## 2. Bus message contract

Every message on `bus.jsonl` follows this shape (the `design_bus_post` tool stamps `messageId` and `ts`):

```json
{
  "messageId": "uuid",
  "runId": "string",
  "ts": "ISO-8601",
  "from": "design-primary | design-research | design-planner | design-designer | design-critic",
  "to":   "design-primary | design-research | design-planner | design-designer | design-critic | all",
  "type": "string (see canonical list below)",
  "phase": "INTAKE | CLARIFY | RESEARCH | PLAN | DESIGN | CRITIQUE | REVISE | PACKAGE | REPORT",
  "severity": "low | medium | high | critical",
  "round": 1,
  "summary": "one-line",
  "artifactRefs": ["plan/design_plan.json"],
  "requestedAction": "what the recipient should do",
  "patchList": [ { "id": "p1", "artifact": "...", "severity": "...", "issue": "...", "fix": "..." } ],
  "replyTo": "messageId | null",
  "payload": null
}
```

Notes:
- `from: "all"` is NOT valid. Only the five concrete sender names are allowed.
- `patchList` is optional and carries the Critic's structured patch list when `type == "critique_fail"` or `type == "revision_request"`.
- The `design_bus_post` tool accepts `patchList` as a JSON-stringified array and parses it server-side.

### Canonical message types

| type                 | from              | to                | meaning                                                  |
| -------------------- | ----------------- | ----------------- | -------------------------------------------------------- |
| `kickoff`            | design-primary    | <subagent>        | (optional, informational only — the `task` invocation is the real signal) |
| `research_done`      | design-research   | design-primary    | "evidence files are written, ready to plan"              |
| `research_followup`  | design-planner    | design-primary    | "Research is insufficient; need targeted re-query"       |
| `plan_done`          | design-planner    | design-primary    | "plan files are written, ready to design"                |
| `plan_clarification` | design-designer   | design-primary    | "the plan contradicts brand_lock; please route to Planner" |
| `plan_amendment`     | design-planner    | all               | "small change to design_plan.json field X"               |
| `design_done`        | design-designer   | design-primary    | "artifacts written, lint clean, ready to critique"       |
| `critique_pass`      | design-critic     | design-primary    | "verdict pass; proceed to PACKAGE"                       |
| `critique_fail`      | design-critic     | design-primary    | "verdict fail; see patch_list (embedded in patchList)"   |
| `revision_request`   | design-primary    | design-designer   | "apply patch_list; only touch listed files"              |
| `status`             | any sender        | all               | "I'm at step N of M; no action required"                 |

Routing invariants:
- Only `design-primary` posts `revision_request`. Critic posts `critique_fail` to Primary; Primary then issues the `revision_request` to Designer.
- Only `design-primary` posts `kickoff`. In practice the kickoff is implicit in the `task` invocation, so a separate bus message is optional.
- All subagent ↔ subagent communication is routed through Primary. A subagent posting `to: <other-subagent>` is allowed in the schema (for trace clarity) but Primary is responsible for the actual re-invocation.

### Severity scale

- **low** — informational, no action required
- **medium** — needs attention but workflow continues
- **high** — workflow must pause until acted on
- **critical** — workflow must abort; Primary should escalate to user

## 3. Hand-off contracts (what's "done" looks like)

| Phase      | Done means                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| RESEARCH   | evidence.json, research.md, brand_lock.md, AND research/assets/manifest.json exist; ≥ 3 reference binaries downloaded; `research_done` posted |
| PLAN       | `plan/design_system.json` exists & passes schema (≥ 4 palette tokens, all required typography roles, grid, motif, voice, lockup, asset_usage_policy); the other four plan files exist & parse; `deliverable_manifest.json::min_items` reflects the intended count (default ≥ 11 = 10 PNGs + 1 gallery; set lower for user-specified quantity runs) AND every PNG entry's `required_tokens` cite token names from `design_system.json`; `plan_done` posted |
| DESIGN     | Every required PNG + 00-gallery.html exists; `artifact_lint` returns `ok: true`; `design_done` posted        |
| CRITIQUE   | `review/critique_round_<N>.{json,md}` exist; one of `critique_pass`/`critique_fail` posted                   |
| PACKAGE    | `outputs/runs/<runId>/final/00-index.html` exists; `package-manifest.json` exists; gallery is linked; any `artifacts/_revisions/r<N>/` archived earlier rounds are copied along |

If you cannot satisfy your phase's "done" condition, post a `status` with `severity: "high"` and stop. **Never** post a `*_done` message you have not earned.

## 4. Revision-loop rules

- The harness budget is `DESIGN_MAX_REVISION_ROUNDS = 2` by default.
- A "round" is: Designer produce → Critic verify.
- Critic posts a single message to **Primary** on each round (`critique_pass` or `critique_fail`). Critic never addresses Designer directly.
- On `critique_fail` AND `round < max`:
  - Primary posts a `revision_request` to Designer (carrying `patchList`) and re-invokes Designer with `task`.
  - Designer reads `review/critique_round_<N>.json`, fixes ONLY listed artifacts, bumps `artifact-manifest.json::revision`, re-runs `artifact_lint`, and posts `design_done` with `round: N+1`.
  - Primary re-invokes Critic for round `N+1`. Critic must be **stricter** about regressions of previously passing dimensions.
- After max rounds, Primary packages anyway and lists remaining issues prominently in `11-technical-notes.md`.

**v1 preservation across revision rounds.** When Designer re-runs `image_generate` / `image_edit` for the same `id`, the tools auto-archive the existing PNG (and its sidecar) into `artifacts/_revisions/r<existingRevision>/<original-subpath>/` before writing the new file. The live path (`artifacts/edits/<id>.png` or `artifacts/generated-images/<id>.png`) always holds the LATEST revision, so the gallery + the deliverable manifest keep referencing it unchanged; v1 (and earlier) remain inspectable under `_revisions/` so Critic and end-users can compare versions. Designer must NEVER write into `artifacts/_revisions/` directly — it is owned by the image tools.

## 5. Non-recursion rule

Subagents have `permission.task = deny`. Only `design-primary` may invoke subagents. If a subagent finds it needs another subagent's work, it must:
1. Stop.
2. Post a message describing what it needs.
3. Let Primary decide whether to re-invoke the other subagent.

This is the single most important architectural rule. It prevents fan-out explosions and infinite recursion.

## 6. Idempotency

- `design_bus_post` is append-only. Re-posting an identical message produces a duplicate; the recipient should deduplicate by `messageId`.
- `run_init` with the same `runIdOverride` will recreate scaffolding but will overwrite `brief.json`.
- `export_package` overwrites the `outputs/runs/<runId>/final/` directory on every call.
- `image_generate` / `image_edit` re-invoked with the same `id` overwrite the LIVE path BUT first move the previous file (and its sidecar) into `artifacts/_revisions/r<prevRevision>/…` — so v1 is never lost across revision rounds.

## 7. Concurrency

- The agents within a single run are sequenced by Primary; they do not run concurrently.
- Within Research, multiple `websearch` / `webfetch` calls may run in parallel — Research is internally batched.
- Across runs, the harness supports concurrent `runId`s (independent directories). Do not write outside your own `runId`.

## 8. Failure modes & recovery

| Failure                          | Recovery                                                                  |
| -------------------------------- | ------------------------------------------------------------------------- |
| Research returns no evidence     | Primary asks user one fallback question; Research records "no data found" |
| Planner has internal contradiction | Planner posts `research_followup`; Primary re-runs Research once          |
| Designer crashes mid-run         | Re-invoke Designer with the same prompt; manifests are idempotent         |
| `artifact_lint` fails            | Designer must fix and re-run lint before posting `design_done`            |
| Critic fails repeatedly          | After max rounds, package anyway; flag in final report                    |
| `image_generate` / `image_edit` backend down | Fall back to mock backend (env var); mock still writes real 1×1 PNGs so lint can pass |

## 9. File-write etiquette

- Subagents may **only** edit files under their own designated directory (Research → `research/`, Planner → `plan/`, Designer → `artifacts/`, Critic → `review/`).
- Primary may write `brief.json`, `final/` (via `export_package`), and may amend `bus.jsonl` (via `design_bus_post`).
- Nobody edits another agent's directory. If you think you need to, post a message instead.

## 10. Design-system contract (must-use)

The `plan/design_system.json` file is the **single source of truth** for every cross-deliverable rule (palette, typography, grid, motif, voice, lockup, imagery, asset usage). Ownership and consumption:

- **Planner writes it first.** Before `deliverable_manifest.json` exists, `design_system.json` must exist and pass schema validation. The plan files reference token names defined here.
- **Positioning is upstream of `system_thesis` + `voice`.** Per `brand-identity` SKILL §0 / §0.5, Planner anchors `design_system.json::system_thesis` and `voice` in the three MI/BI/VI blocks under `brief.json::resolvedScope`: `mind_identity` (identity_essence + feelings_to_evoke + core_mission_or_values + trust_anchors), `behavior_identity` (voice_register + primary_audience + behavior_signals), and `visual_identity` (design_system_preference + style_axis_preference + aesthetic_constraints). All three are elicited by Primary at CLARIFY time across MI → BI → VI rounds. A design system authored without positioning is "consistently wrong" — Critic's `system_consistency` rubric verifies that the rendered set actually reads as the chosen archetype's feelings.
- **Authoring mode is steered by `brief.json::resolvedScope.visual_identity.design_system_preference`** (set by Primary at CLARIFY time as part of the Round 3 VI batch; the legacy flat `resolvedScope.design_system_preference` is a backwards-compat shim): `use_reference` copies a bundled reference under `.opencode/skills/design-system/reference/` (rewriting `runId` and adding `derived_from.reference`); `derive_new` synthesizes a brand-new system from research; `let_system_choose` (or absent) lets Planner pick and record rationale in `task_breakdown.md`. See `design-system` SKILL §9.1–9.2 for the full table and known-reference target map.
- **Designer reads it before every prompt.** Every `image_edit` / `image_generate` prompt must quote the system's palette hex codes verbatim and name the typography role being used. Paraphrasing is drift.
- **Critic verifies cross-PNG consistency against it.** The dedicated rubric dimension `system_consistency` (threshold ≥ 4, hard-fail at < 4) checks that every required PNG shares the same palette tokens, type stack, motif system, voice register, and lockup string.
- **`artifact_lint` enforces presence + schema + per-sidecar token compliance.** A missing or schema-invalid `design_system.json` is a hard error. A required PNG whose sidecar prompt does not cite the primary palette token is a warning that escalates Critic's review.
- **Designer cannot modify it.** If Designer believes a token is wrong, it posts `plan_clarification` to Primary; Primary re-invokes Planner for a `plan_amendment`.
- **`plan_amendment` round counts:** when Planner amends `design_system.json` (palette, typography, motif, voice, lockup), the change applies to ALL deliverables in the run — Designer must re-render any PNG that no longer matches. Critic's regression check (see `critic-rubric` §8) cross-checks this.

Schema (canonical; locked across versions of the harness):

```jsonc
{
  "schema_version": "1.0.0",                         // required; SemVer
  "runId": "string",                                  // required
  "mode": "extension | rebrand | speculative_concept",// required; mirrors design_plan.json::mode
  "derived_from": {                                   // optional but recommended
    "brand_lock": "research/brand_lock.md",
    "evidence":   "research/evidence.json",
    "brief":      "brief.json"
  },
  "system_thesis": "1–3 sentence design system thesis",
  "palette": {
    "tokens": [                                       // required; min 4
      { "name": "string", "hex": "#RRGGBB", "role": "primary|secondary|text|surface|accent|semantic|mono",
        "usage_pct_max": null, "notes": "string" }
    ],
    "contrast_rules": ["string", "..."],
    "do_not":         ["string", "..."]
  },
  "typography": {
    "stack_cjk":   ["string", "..."],                 // required if brief contains zh
    "stack_latin": ["string", "..."],                 // required
    "stack_mono":  ["string", "..."],
    "roles": {                                        // required: display, headline, body
      "display":  { "family": "...", "weight": "...", "size_px_at_1024x1792": "...", "use": "..." },
      "headline": { "...": "..." },
      "subhead":  { "...": "..." },                   // optional
      "body":     { "...": "..." },
      "caption":  { "...": "..." },                   // optional
      "mono":     { "...": "..." }                    // optional
    },
    "cjk_punctuation": "string",
    "lockup_rule":     "string"
  },
  "grid": {                                           // at least one of the three required
    "poster_1024x1792": { "columns": 6,  "outer_margin_px": [80,80,96,64], "gutter_px": 24 },
    "social_1024x1024": { "columns": 4,  "outer_margin_px": [80,80,80,80], "gutter_px": 24 },
    "banner_1792x1024": { "columns": 12, "outer_margin_px": [80,128,80,128], "gutter_px": 24 }
  },
  "motif_system": {                                   // required
    "name": "string", "description": "string",
    "do": ["string", "..."], "do_not": ["string", "..."]
  },
  "imagery_strategy": {                               // required
    "approach": "string", "photo_treatment": "string",
    "no_stock_cliches": ["string", "..."]
  },
  "voice": {                                          // required
    "register": "string",
    "principle_keywords": ["string", "..."],
    "do_say":     ["string", "..."],                  // min 2
    "do_not_say": ["string", "..."]                   // min 2
  },
  "lockup": {                                         // required
    "string_zh": "string", "string_en": "string",
    "clear_space_px": 32,
    "placement_rules": ["string", "..."]
  },
  "asset_usage_policy": {                             // required
    "do_not_replace_asset_ids": ["string", "..."],
    "preferred_tool": "image_edit | image_generate",
    "image_generate_use_when": "string"
  },
  "do_not_use": ["string", "..."]                     // required; cross-deliverable cliché list
}
```

`artifact_lint` validates: presence, `schema_version`, all required top-level keys, `palette.tokens.length >= 4`, every token has `name`+`hex` (matches `/^#[0-9a-fA-F]{6}$/`)+`role`, typography roles include at least `display`+`headline`+`body`, lockup defines at least one of `string_zh`/`string_en`, voice has ≥ 2 `do_say` and ≥ 2 `do_not_say`, at least one of the three grid sizes is defined.
