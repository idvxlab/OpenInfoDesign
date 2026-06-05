---
name: copywriting-bilingual
description: Short helper for crafting on-image text strings (headline, kicker, lockup, CTA) that get baked INTO each PNG via the image_edit / image_generate prompt. The harness no longer produces a separate copywriting.md deliverable.
license: MIT
metadata:
  audience: design-designer
  workflow: ai-design-harness
---

# On-Image Text Helper

The harness now bakes copy directly into the rendered PNG. There is NO `copywriting.md` deliverable. Use this skill to choose the exact strings you will paste into the image prompt's `ON-IMAGE TEXT (verbatim)` block.

## 1. Language scope

Look at `design_plan.json::copywriting_strategy.languages`. Only emit the languages declared there. Common values:

- `["zh"]`        — Chinese only
- `["en"]`        — English only
- `["zh", "en"]`  — Bilingual; write both

For a single-language run, do not pad with the other language out of habit.

## 2. The four on-image text roles

For every poster / social card / signage deliverable, decide ONE string per role:

| Role     | Length budget (zh / en)            | Use                                       |
| -------- | ---------------------------------- | ----------------------------------------- |
| headline | 4–8 zh chars / 2–4 en words        | The single declarative claim              |
| kicker   | 12–24 zh chars / 8–16 en words     | One line of context above/below headline  |
| lockup   | the official organisation name     | Top-left or bottom-right placement        |
| meta     | 6–14 chars / 4–10 words            | Date · location · CTA · monospaced strip  |

Never use more than these four roles in a single PNG. Two roles is often plenty.

## 3. The "would a real human say this?" test

Bad AI copy reads like a thesaurus exploded:

- 「赋能未来 · 引领变革」  ← generic, says nothing
- 「Empowering the future of innovation」  ← same

Good copy makes a specific claim or asks a specific question:

- 「在创新之前，先理解人」  ← specific worldview
- 「Innovation begins with people」  ← carries the same claim

Reject any candidate that fails the "would someone at this organisation say this out loud" test.

## 4. CJK punctuation rules

When the on-image text is Chinese, use:

- Full-width comma `，` not half-width `,`
- Full-width period `。` not `.`
- Full-width quotes `「」` `『』` not `"` `'`
- Full-width colon `：` not `:`
- Arabic numerals are fine; add a thin space around Latin tokens (`AI 设计 Harness`).

## 5. Choosing strings: emit them into the prompt verbatim

Once you have your headline / kicker / lockup / meta, write them into the prompt's `ON-IMAGE TEXT (verbatim, do not paraphrase)` block. Example:

```
ON-IMAGE TEXT (verbatim, do not paraphrase):
  headline (zh): "在创新之前，先理解人"
  headline (en): "Innovation begins with people"
  kicker:        "上海创智学院 · 2026 招生季"
  lockup:        official-logo (from reference 1; do not redraw)
  meta:          "Shanghai · April 2026 · 招生开放"
```

The model treats `verbatim` literally. If you forget the `(verbatim)` clause, expect drift.

## 6. Hard rules

1. No fake Latin / `Lorem ipsum` / `Sample Headline` — Critic auto-fails this.
2. Only emit the languages declared in the plan. An undeclared language is a soft fail.
3. Don't claim Research facts that aren't in `evidence.json` (e.g. "since 1958" when Research found "founded 2024").
4. Don't reuse the same headline across every card; the set should feel like a system with variation.
5. The lockup string MUST match the official name exactly as recorded in `evidence.json::target`.
