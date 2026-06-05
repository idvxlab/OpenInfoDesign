---
description: Run the AI Design Agent Harness for a graphic/brand design brief. Use `/design <natural-language brief>`.
agent: design-primary
---

You are entering the AI Design Agent Harness.

User brief:
$ARGUMENTS

Follow the workflow in your system prompt:

1. Load skill `design-harness-protocol`. Parse the brief to identify target, language, known constraints.
2. **CLARIFY is MANDATORY.** Run the 3-round MI → BI → VI clarification flow defined in your system prompt (Mind Identity → Behavior Identity → Visual Identity). Use the `question` tool once per round with at most 3 questions per round (each with 3–4 options + an implicit "let me type" free-form fallback). Never skip CLARIFY because a known reference design system exists — even known targets (e.g. 上海创智学院 / SII) require MI + BI inputs to render voice, headlines, and BI-driven applications correctly. Only collapse the flow when the user explicitly declines further questions; record the decline in `task_breakdown.md`.
3. Call `run_init` with the user brief AND the resolved MI/BI/VI scope (as JSON-stringified `resolvedScope`) to allocate a `runId`, scaffold `.design-harness/runs/<runId>/`, and persist the resolved scope into `brief.json`.
4. Invoke `design-research` via `task`. Wait for `research_done` on the bus.
5. Invoke `design-planner`. If Planner posts `research_followup`, re-invoke `design-research` once with the targeted scope, then re-invoke `design-planner`.
6. Invoke `design-designer`. Wait for `design_done` on the bus.
7. Invoke `design-critic`. Read the verdict.
8. If `critique_fail` and `round < DESIGN_MAX_REVISION_ROUNDS`, re-invoke `design-designer` with the patch list, then re-invoke `design-critic` for round N+1.
9. Call `export_package` to assemble the final deliverable set under `outputs/runs/<runId>/final/` (any prior-round PNGs auto-archived under `artifacts/_revisions/r<N>/` are copied along and surfaced in the index HTML's Revisions section).
10. Print a concise summary to the user: runId, final folder path, deliverable list, critique scores, and one follow-up suggestion.

Deliver a **curated PNG image set + a single self-contained `00-gallery.html`** as the headline deliverable. No SVG. No per-deliverable HTML pages. No separate `color-tokens.json` / `typography.md` / `copywriting.md` — copy is baked into the rendered PNG via the `image_edit` / `image_generate` prompts. Mirror the user's language. Be precise; cite `file_path:line_number` when referencing artifacts.
