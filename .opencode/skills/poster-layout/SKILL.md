---
name: poster-layout
description: How to bake poster, social-card, and signage layout decisions directly INTO the image_edit / image_generate prompt (since the final deliverable is a PNG, not an HTML grid). Includes canonical sizes, anatomy, and lockup placement rules.
license: MIT
metadata:
  audience: design-designer
  workflow: ai-design-harness
---

# Poster Layout Skill

The harness no longer outputs `poster.html` / `social-campaign.html`. Layout decisions now live BAKED INTO the rendered PNG. Your job is to phrase the `image_edit` / `image_generate` prompt so the model places elements correctly inside the frame.

## 1. Canonical sizes (pass to the tool's `size` arg)

| Surface       | Pixel size      | Aspect | Use                            |
| ------------- | --------------- | ------ | ------------------------------ |
| Poster        | 1024 × 1792     | 9:16   | Hero / campaign posters        |
| Social square | 1024 × 1024     | 1:1    | One card of the social set     |
| Social story  | 1024 × 1792     | 9:16   | Reuse poster anatomy           |
| Banner / sign | 1792 × 1024     | 2:1    | Signage, merch packshot wide   |
| Merch packshot| 1024 × 1024     | 1:1    | Tote, mug, tee mockup          |

## 2. Poster anatomy (1024×1792 prompt template)

```
COMPOSITION (portrait 1024×1792):
- top-left (~96px from top, ~80px from left): organisation lockup (small, uppercase, letter-spaced)
- center band (rows 30%–65%): hero subject anchored to the lower-right thirds intersection
- bottom-left (rows 70%–88%): primary headline, then kicker beneath at lighter weight
- bottom-right (last 64px): CTA chip · date · location · monospaced
- outer safe area: 80px top/left, 96px bottom, 64px right
```

Translate this directly into the prompt:

```
EDIT INSTRUCTION:
- Place official-logo at top-left, 96px from top edge, 80px from left edge.
- Anchor the hero subject at the lower-right thirds intersection (~70% width, ~55% height).
- Render the primary headline at the bottom-left band, 88px line-height, brand ink #0d1117.
- Render a kicker line beneath the headline at 32px, opacity 0.7.
- Reserve a 64px bottom-right monospaced strip for the CTA / date / location.
- Keep an 80px outer safe area on top/left, 96px on bottom, 64px on right.
```

The model will not lay these out perfectly every time — but it will lay them out 10× better than if you skip the spec.

## 3. Social card system (4 cards, 1024×1024 each)

Deliver the social campaign as **four separate PNGs** (`04-social-card-announce.png`, `05-social-card-portrait.png`, `06-social-card-call.png`, plus optionally `04b-social-card-data.png`). Each card is built with the SAME system but a DIFFERENT primary mode:

| Mode         | Background      | Voice                | Composition                                                 |
| ------------ | --------------- | -------------------- | ----------------------------------------------------------- |
| `announce`   | brand accent    | declarative          | Big headline center; lockup small in corner                 |
| `portrait`   | paper           | observational        | Photo-like portrait; headline at one edge                   |
| `call`       | ink (dark mode) | imperative           | Type-driven; CTA verb dominates                             |
| `data`       | paper + rule    | factual              | Single big number / date; small kicker; lockup at corner    |

In each prompt, name the mode explicitly so the model treats the set as a system:

```
EDIT INSTRUCTION (mode: announce):
- Background: brand accent #c8302a, edge-to-edge.
- Lockup: top-left, paper-color, small, letter-spaced.
- Headline (paper color): "在创新之前，先理解人" / "Innovation begins with people",
  set bold, centered, 88pt, max width 80% of frame.
- Footer line: monospaced, 14px, paper color, 64px from bottom.
- No glowing nodes, no fake Latin, no gradients.
```

## 4. Lockup placement

The lockup is the small typeset of the organisation name + an optional mark. Rules:

- Top-left of posters (aligned with the column grid)
- Bottom-right of social cards (lower-weight, conversational)
- NEVER center the lockup. Centered lockups read as "logo soup".
- For `image_edit` with the official logo as a reference, the prompt MUST give pixel coordinates / corner anchors so the model preserves geometry.

## 5. On-image text rules

The PNG IS the deliverable. The on-image text must be:

- In the language(s) declared in `design_plan.json::copywriting_strategy.languages`
- Written **verbatim** in the prompt; the model is told NOT to paraphrase
- Punctuation-correct for CJK (full-width comma `，`, full-width quotes 「」)
- Free of fake Latin / `Lorem ipsum` / `Sample Headline`
- Sized to the canonical scale (display headline 88–120pt, kicker 28–36pt, meta 14–16pt at 1024×1792)

## 6. Failure patterns the Critic auto-flags

- Headline and lockup fighting for the same area
- Lockup floating in dead-center of the frame
- Hero subject cropped at safe-area edges (must be inside the safe area unless intentionally bleeding)
- CTA chip touching the page edge
- Inconsistent type scale across the campaign set (one card at 88pt headline, another at 56pt with no system reason)
- Background `mode` not matching the card's stated voice

## 7. Gallery HTML layout (the ONE HTML deliverable)

`00-gallery.html` is a separate concern from the PNGs themselves. Layout rules for the gallery:

- Single page, inline `<style>`, no JS.
- Brief + design intent at the top.
- Responsive grid for the PNGs: `grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));` with 16–24px gap.
- Each thumb is a card: `<figure>` with `<img src="generated-images/01-...png">` + `<figcaption>` showing id, purpose, references.
- Mobile: stack to one column.
- No external fonts; CJK fallback stack: `"PingFang SC", "Noto Sans SC", "Source Han Sans", system-ui, sans-serif`.
