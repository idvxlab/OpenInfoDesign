# Architecture · AI Design Agent Harness

This document explains *why* the system looks the way it does. The README covers *what* it does and *how to run it*.

---

## 1. Design constraints (from the brief)

The 实训 brief states:

- At least three agents — Planner / Designer / Critic — each with independent context.
- A unified scheduling framework with task scheduling, message passing, context management and simple error handling.
- CLI interaction; user provides a natural-language design brief.
- Creative copywriting alongside visual output.
- Final deliverable: a curated *set* of design files plus ≤ 3-page technical PPT.

GPT-5.5-Pro's implementation guideline adds:

- Use **OpenCode native agents** + a thin Harness runner + a file blackboard, not a from-scratch Python framework.
- **Five agents**, not three: Primary + Research + Planner + Designer + Critic.
- Inter-agent communication must be **bidirectional**, not a linear pipe.
- Subagents must **not** recursively spawn subagents (real-world bug source).
- The image-generation tool is supportive, not the spine; primary outputs are deterministic HTML / SVG / Markdown / JSON.

---

## 2. Topology

```
                       ┌──────────────────────┐
                       │      USER (TUI)      │
                       └─────────┬────────────┘
                                 │
                       ┌─────────▼────────────┐    primary agent
                       │   design-primary     │    (Claude Opus 4.7, max reasoning)
                       │   orchestrator       │
                       └─┬───┬───┬───┬────────┘
                         │   │   │   │            task tool — only Primary
              ┌──────────┘   │   │   └──────────┐ may call subagents
              ▼              ▼   ▼              ▼
     ┌─────────────────┐ ┌──────────┐ ┌─────────────────┐
     │ design-research │ │ design-  │ │  design-designer│
     │ (GPT 5.5 high)  │ │ planner  │ │  (Opus 4.7 max) │
     └─────────┬───────┘ │ (GPT 5.5)│ └────────┬────────┘
               │         └────┬─────┘          │
               │              │                │
               │              │                ▼
               │              │       ┌─────────────────┐
               │              │       │   design-critic │
               │              │       │   (Opus 4.7 max)│
               │              │       └────────┬────────┘
               │              │                │
               └──────────────┴────────────────┴── all agents read/write the
                                                    same .design-harness/runs/<runId>/
                                                    file blackboard and bus.jsonl
```

Five agents is the **smallest** count that satisfies the brief without collapsing roles:

- Primary cannot also be the Critic — independent evaluation is a stated requirement.
- Research cannot be merged into Planner — Planner is given **no web access** to prevent it from improvising facts.
- Designer needs a creative temperature (0.7) incompatible with Planner's analytical temperature (0.2).
- Critic must be **stricter** than Designer — same model family but at temperature 0.1; the reasoning effort is encoded in the model name suffix `(max)`.

We did **not** add per-asset agents (Logo Agent, Color Agent, Poster Agent, …). Open Design's experience and the GPT-5.5 guideline both warn this is a common over-engineering trap. One Designer with strong skills + a structured plan + a strict Critic beats five micro-Designers.

---

## 3. Communication layers

### 3.1 The shared file blackboard

For each run, all agents read and write under:

```
.design-harness/runs/<runId>/        per-run scratch (intermediate state)
├── brief.json
├── bus.jsonl
├── research/    (only design-research writes; everyone reads)
├── plan/        (only design-planner writes; everyone reads)
├── artifacts/   (only design-designer writes; everyone reads)
│   ├── edits/             ← latest revision (image_edit outputs)
│   ├── generated-images/  ← latest revision (image_generate outputs)
│   └── _revisions/r<N>/   ← prior-round versions, auto-archived on overwrite
└── review/      (only design-critic writes; everyone reads)

outputs/runs/<runId>/final/          shippable bundle (export_package output)
└── … mirror of the above + 00-index.html + package-manifest.json
```

This is the **authoritative state**. The bus is for *signals about state*, not state itself.

**Test-script artifacts** live under `outputs/_tests/<category>/runs/<runId>/` (smoke, live-probe, validate-image-tools, buscomms, endpoint-tests) — kept off the top-level `outputs/runs/` listing so end users can find their real runs without sifting through tests.

### 3.2 The JSONL bus

`bus.jsonl` is append-only. Each line is one structured message:

```json
{
  "messageId": "uuid",
  "runId": "...",
  "ts": "...",
  "from": "design-critic",
  "to":   "design-designer",
  "type": "revision_request",
  "severity": "high",
  "round": 1,
  "summary": "...",
  "artifactRefs": [...],
  "requestedAction": "...",
  "replyTo": "messageId | null",
  "payload": null
}
```

Tools:

- `design_bus_post` — append with server-stamped `ts` + `messageId`.
- `design_bus_read` — filter by recipient (`agent`), `type`, `minRound`, `sinceMessageId`.

The bus enables **non-linear** flow:

- Planner can post `research_followup` to Primary mid-flow.
- Designer can post `plan_clarification` to Planner when the plan contradicts `brand_lock`.
- Critic can post a `revision_request` directly addressed to Designer, plus a status message to Primary.
- Any agent can broadcast `status` to `all` for observability without changing flow.

### 3.3 Why not direct subagent-to-subagent calls?

Two reasons:

1. **Safety.** OpenCode's `task` tool, when granted to subagents, has been observed to recurse and spawn fan-outs that hang or burn tokens. The guideline explicitly recommends `task: deny` on every subagent.
2. **Coherence.** A single orchestrator simplifies error handling, retry, and progress reporting. Subagents that talk to each other through Primary look slower on paper but converge faster in practice because Primary can de-duplicate, batch, and prioritize.

The bus + blackboard restore the *appearance* of bidirectional communication without the cost — agents can address each other, but Primary remains the routing layer.

---

## 4. State machine

```
START
  │
  ▼
INTAKE      ── run_init: allocate runId, create dirs, write brief.json
  │
  ▼
CLARIFY    ── ≤ 3 question-tool prompts, only if critical fields missing
  │
  ▼
RESEARCH   ── design-research writes evidence.json / brand_lock.md / research.md
  │              posts research_done on bus
  ▼
PLAN       ── design-planner writes design_plan.json + acceptance_criteria.md +
  │              task_breakdown.md + deliverable_manifest.json
  │              posts plan_done OR research_followup (re-runs RESEARCH once)
  ▼
DESIGN     ── design-designer writes artifacts/* including generated images
  │              runs artifact_lint, posts design_done
  ▼
CRITIQUE   ── design-critic writes review/critique_round_<N>.{json,md}
  │              posts critique_pass OR critique_fail (+ revision_request)
  ▼
revise?    ── if critique_fail AND round < DESIGN_MAX_REVISION_ROUNDS:
  │              re-run DESIGN with patch list, then CRITIQUE for round N+1
  ▼
PACKAGE    ── export_package: copy run to outputs/runs/<runId>/final/,
  │              including any artifacts/_revisions/r<N>/ archived earlier rounds,
  │              render 00-index.html (with Revisions section), write package-manifest.json
  ▼
REPORT     ── Primary prints concise summary + one follow-up suggestion
  │
  ▼
DONE
```

---

## 5. Permissions matrix

| Agent             | edit | bash       | webfetch/search | task                            | question | skill |
| ----------------- | ---- | ---------- | --------------- | ------------------------------- | -------- | ----- |
| design-primary    | ✅   | (none)    | ❌              | ✅ → research/planner/designer/critic | ✅       | ✅   |
| design-research   | ✅   | (none)    | ✅              | ❌                              | ❌       | ✅   |
| design-planner    | ✅   | (none)    | ❌              | ❌                              | ❌       | ✅   |
| design-designer   | ✅   | node/pnpm | ❌              | ❌                              | ❌       | ✅   |
| design-critic     | ✅   | node     | ✅ (sparingly)  | ❌                              | ❌       | ✅   |

Custom tool allow-list: `design_bus_*`, `image_generate`, `artifact_lint`, `export_package`, `run_init`, `research_fetch`.

This permission shape encodes the architecture: only Primary asks the user, only Research/Critic touch the network, only Designer touches generation, only Critic touches verification, and **no one** can recursively spawn agents.

---

## 6. Failure modes & recovery

| Mode                                  | Detection                                       | Recovery                                                                 |
| ------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------ |
| Research returns no evidence          | `evidence.json` has `existing_brand_assets_found: false` and zero `official_sources` | Primary asks user one fallback question; record "no data" in brand_lock |
| Planner has internal contradiction    | Planner posts `research_followup`               | Primary re-runs Research once with the targeted scope                    |
| Designer crashes mid-run              | Bus has `design_done` missing                   | Primary re-invokes Designer; the manifest is idempotent so partial work is reused |
| `artifact_lint` fails after Designer  | `ok: false` in lint output                      | Designer must fix before posting `design_done`; never advance to Critic |
| Critic fails round 2 too              | `critique_fail` after `DESIGN_MAX_REVISION_ROUNDS` | Package anyway; flag remaining issues in `11-technical-notes.md`     |
| Image backend down                    | `image_generate` throws                         | Designer can switch `DESIGN_IMAGE_BACKEND=mock`; Critic flags missing pngs as warn |
| Subagent tries to recurse             | `task` permission denied at config              | Hard failure at OpenCode level, fast and visible                         |

---

## 7. Why deterministic artifacts beat image-only delivery

The brief says "design tools (e.g. text-to-image)". A purely image-driven harness would be:

- non-reproducible (each generation differs)
- hard to grade (Critic can't inspect pixels precisely)
- fragile (image backends fail more than file systems)

So we anchor the deliverable in **HTML / SVG / JSON / Markdown**, which are:

- deterministic (the same plan produces the same HTML)
- inspectable (Critic reads the source)
- diffable across revision rounds
- self-contained (HTML uses inline styles + local images, no network at view time)

Images are *integrated* into HTML, not the deliverable itself. This is the same pattern Open Design uses: a coding agent at the core, images as supporting media.

---

## 8. Why this satisfies the 实训 grading rubric

| Requirement                                                                | How we meet it                                                       |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| ≥ 3 functionally distinct agents incl. Planner / Designer / Critic         | 5 agents incl. Primary + Research + Planner + Designer + Critic      |
| Independent contexts, unified scheduling, no information chaos             | Each subagent has its own session; Primary is the scheduler          |
| Task scheduling, message passing, context management, simple error handling | State machine + JSONL bus + file blackboard + hard-fail gates       |
| At least CLI interaction                                                   | `/design <brief>` command + optional `pnpm design:run`               |
| Creative copywriting                                                       | `copywriting-bilingual` skill + Designer produces a copy system     |
| Deliverable: curated set, not a single file                                | Planner enforces ≥ 10 required deliverables; export_package indexes |
| ≤ 3-page tech PPT showing architecture                                     | `ARCHITECTURE.md` distills to the 3 slides described in the README   |
| Sample run: 创智学院                                                       | The Research agent prompt names the canonical query set explicitly  |

---

## 9. The three PPT slides (derived from this doc)

1. **System overview.** The topology diagram in §2. One line per agent + the file blackboard.
2. **Workflow + revision loop.** The state machine in §4 plus the bus schema in §3.2. Highlight the bidirectional bus.
3. **Demo results.** Screenshot of `outputs/runs/<runId>/final/00-index.html`, the Critic verdict block, and the deliverable manifest table. Three rows of generated images at the bottom, with the new Revisions-history strip showing any v1 PNGs that were archived when v2 superseded them.

That is the entire technical narrative the grader needs.
