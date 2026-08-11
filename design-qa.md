# Deal card and Momentum design QA

## Scope

The earlier card-layout package changed the deal card composition and card-specific styling.

The current Momentum correction changes only the browser-side chart renderer, chart-specific styling, its footer allocation, focused tests, and supporting documentation.

The cumulative `momentum_story.sparkline_votes` payload, bounded history, site title, tagline, receipt logo, header controls, heat stamps, five-stroke tally icon, deal copy, filters, pagination, Keep Tabs behavior, and Since You Were Away behavior remain unchanged by this correction.

## Visual source

The approved layout reference is `C:\Users\wangb\.codex\generated_images\019fe93f-c7cd-7cd3-96a5-3de30bcd7b9f\exec-1d52f759-39a8-4c84-b85c-f188a827632d.png`.

The approved Momentum reference is the same 1353 by 1163 visual, with stepped interval-gain charts in the deal-card footers.

The final combined reference and implementation capture is `C:\Users\wangb\.codex\visualizations\2026\08\10\019fe93f-c7cd-7cd3-96a5-3de30bcd7b9f\momentum-step-comparison-final.png`.

The final desktop capture is `momentum-step-same-latest.png` at 1264 by 1023 pixels.

The final mobile footer capture is `momentum-step-mobile-footer-360x640-final.png` from a 360 by 640 viewport.

The final TV capture is `momentum-step-tv-1920x1080-final.png` from a forced-TV 1920 by 1080 viewport.

The earlier card-layout comparison and responsive captures remain stored beside these files as `deal-card-comparison-final.png`, `deal-card-desktop-final.png`, `deal-card-mobile-360x640-final.png`, and `deal-card-tv-1920x1080-final.png`.

## QA passes

The first desktop comparison confirmed the selected split-ledger hierarchy, compact 16:9 image stage, original title and logo, original heat stamps, original tally icon, and a single quieter top ribbed edge.

The first responsive pass found that long membership conditions could form an awkward word stack inside the narrow value column.

The condition copy was moved into the descriptive ledger column, while price, discount, tally icon, and vote count remained grouped in the value column.

The second pass confirmed six rendered cards, six original tally icons, six heat-stamp variants, five eligible Momentum charts, and one intentional no-chart state without an empty layout hole.

The final alignment pass confirmed an equal 13.6-pixel footer inset across the first three cards despite different title lengths.

At the same 371.46-pixel card width, the representative card height decreased from 503.5 pixels to 370.27 pixels, a 26.5 percent reduction.

The 360 by 640 9:16 pass rendered a 312.8-pixel-wide card with a fluid two-column ledger, a wrapping footer, and no horizontal overflow.

The forced-TV 1920 by 1080 pass retained the TV class, readable tally and rate sizing, fluid ledger columns, wrapping footer, and no horizontal overflow.

The final desktop comparison preserved the exact title `I'LL HAVE WHAT YOU'RE HAVING`, the `/assets/logo-mark.svg` logo source, the existing heat-stamp treatments, and the existing tally SVG on every card.

The first Momentum comparison reproduced the live defect: cumulative vote totals were normalized independently per card into a 108 by 16 pixel line, so unrelated deals appeared to share the same generic rise.

The corrected renderer derives only adjacent gains from the existing cumulative buckets and uses a shared, capped scale across the accepted snapshot.

A post-deploy production check found that a two-tally minimum scale could clip common three-tally gains, making real `-1, 3, 3` and `1, 3, 1` histories look identical.

The shared positive scale now has a five-tally floor, preserving visible resolution across common one-to-five tally movements while the percentile cap still limits true outliers.

The final comparison shows two deals whose visible latest count is `+1`: one cadence declines while the other remains flat, so the chart adds a distinct history without contradicting the current-count label.

The rising example is also visibly distinct at rendered card size, while missing observations split the line and fill instead of being bridged.

The corrected desktop chart renders at 136 by 48 pixels, and the representative card is 399.45 pixels high, about 7.9 percent taller than the 370.27-pixel compact card and within the 10 percent visual budget.

The 360 by 640 pass rendered a 312.8-pixel-wide card with a 136 by 48 chart, a wrapping footer, and no horizontal overflow.

The 640-pixel CSS viewport reflow proxy for 200 percent zoom rendered a 279.2-pixel-wide card with the full 136 by 48 chart and no horizontal overflow.

The forced-TV 1920 by 1080 pass rendered five eligible charts, preserved the card hierarchy, and showed no page or footer horizontal overflow.

Search filtering reduced the grid to one matching card and one chart; clearing the filter restored six cards and five eligible charts without duplicates.

The Momentum chart retains `role="img"`, a unique generated accessible title, `focusable="false"`, optional omission when no adjacent interval exists, and no hover, animation, storage, or network behavior.

Forced-colors styling removes the translucent area and retains the step, guides, and points with system colors.

The final local browser pass reported no console errors.

## Verification

`node site/tests/deal-card-layout.test.js` passed.

`node site/tests/momentum-story.test.js` passed.

`npm.cmd --prefix site test` passed the complete auto-discovered frontend suite.

`npm.cmd --prefix site run build` passed and regenerated the local static preview.

The approved reference and rendered implementation were inspected together in `momentum-step-comparison-final.png`; no P0, P1, or P2 visual issue remained.

final result: passed
