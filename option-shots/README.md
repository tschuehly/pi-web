# Option cards trial: variant A vs variant B

Branch `option-cards-trial` (not merged). Thomas asked: "Short decisions could be cards that are next to each other instead of a list."

## The two variants

- **A, the rule** (`AskUserCard.optionLayout = "rule"`, the default): a choice question shows cards in a row only when it has at most 4 options and every label is at most 40 characters. Anything else stays the list it was. On a phone the cards wrap 2 per row.
- **B, always cards** (`AskUserCard.optionLayout = "cards"`): every choice question shows cards; long labels make taller cards. On a phone it is 2 per row, or 1 per row when any label is over 40 characters.

In both: the Recommended badge and the one-line detail sit inside the card; the selected card gets a tint and an accent border (the radio or checkbox stays as the check); the automatic Custom choice is a small last card, and picking it opens the Custom field below the row. The inputs are the same native radios and checkboxes as before, so arrow keys, screen readers and the focus ring behave as today.

**To flip:** change `static optionLayout: OptionLayout = "rule";` in `src/client/src/components/AskUserCard.ts` to `"cards"`. The harness flips it with `?v=B`.

## Screenshot pairs

Each row: same scene, variant A on the left, B on the right. Widths 390 px (phone, 2x pixels) and 1280 px (desktop). `transcript` is the card in the Chat transcript; `drawer` is the question drawer above the composer.

| Scene | 390 px A | 390 px B | 1280 px A | 1280 px B |
| --- | --- | --- | --- | --- |
| 2-option short decision (Yes, go / Change it), transcript | [A](A/390-transcript-short-2.png) | [B](B/390-transcript-short-2.png) | [A](A/1280-transcript-short-2.png) | [B](B/1280-transcript-short-2.png) |
| same, Custom picked (field opens below) | [A](A/390-transcript-short-2-custom-open.png) | [B](B/390-transcript-short-2-custom-open.png) | [A](A/1280-transcript-short-2-custom-open.png) | [B](B/1280-transcript-short-2-custom-open.png) |
| 3 options with details, transcript | [A](A/390-transcript-three-details.png) | [B](B/390-transcript-three-details.png) | [A](A/1280-transcript-three-details.png) | [B](B/1280-transcript-three-details.png) |
| 4-option multiple pick, transcript | [A](A/390-transcript-multi-4.png) | [B](B/390-transcript-multi-4.png) | [A](A/1280-transcript-multi-4.png) | [B](B/1280-transcript-multi-4.png) |
| 3 long options (~80 chars, details), transcript | [A](A/390-transcript-long-3.png) | [B](B/390-transcript-long-3.png) | [A](A/1280-transcript-long-3.png) | [B](B/1280-transcript-long-3.png) |
| same, Custom picked | [A](A/390-transcript-long-3-custom-open.png) | [B](B/390-transcript-long-3-custom-open.png) | [A](A/1280-transcript-long-3-custom-open.png) | [B](B/1280-transcript-long-3-custom-open.png) |
| 2-option short decision, drawer | [A](A/390-drawer-short-2.png) | [B](B/390-drawer-short-2.png) | [A](A/1280-drawer-short-2.png) | [B](B/1280-drawer-short-2.png) |
| same, Custom picked | [A](A/390-drawer-short-2-custom-open.png) | [B](B/390-drawer-short-2-custom-open.png) | [A](A/1280-drawer-short-2-custom-open.png) | [B](B/1280-drawer-short-2-custom-open.png) |
| 3 options with details, drawer | [A](A/390-drawer-three-details.png) | [B](B/390-drawer-three-details.png) | [A](A/1280-drawer-three-details.png) | [B](B/1280-drawer-three-details.png) |
| 4-option multiple pick, drawer | [A](A/390-drawer-multi-4.png) | [B](B/390-drawer-multi-4.png) | [A](A/1280-drawer-multi-4.png) | [B](B/1280-drawer-multi-4.png) |
| 3 long options, drawer | [A](A/390-drawer-long-3.png) | [B](B/390-drawer-long-3.png) | [A](A/1280-drawer-long-3.png) | [B](B/1280-drawer-long-3.png) |
| same, Custom picked | [A](A/390-drawer-long-3-custom-open.png) | [B](B/390-drawer-long-3-custom-open.png) | [A](A/1280-drawer-long-3-custom-open.png) | [B](B/1280-drawer-long-3-custom-open.png) |

The first three scenes look the same in A and B (they are short, so both use cards). The difference is the long-options scene: A keeps the list, B shows tall cards (one per row on a phone, three plus Custom across on desktop).

## Overflow

`overflow.json` holds the measurement per scene: anything past the card's right edge, any box whose content overflows, and any sideways page scroll. All 48 scenes (both variants, both widths, transcript and drawer, Custom closed and open) measured 0 px of overflow.

## Changes after first review

Cards now use their full width for labels, with the edit pencil overlaid in the top-right corner. The Recommended badge sits above the label so it stays compact on narrow cards. Variant B remains always cards.

## Re-shoot

`sh option-shots/run.sh` starts the harness on port 5198, shoots both variants and stops it.
