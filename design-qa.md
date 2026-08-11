# Deal card and Momentum design QA

## Scope

The earlier card-layout package changed the deal card composition and card-specific styling.

The current Momentum correction changes only the browser-side chart renderer, chart-specific styling, the visible tally-delta composition, its footer allocation, focused tests, and supporting documentation.

The cumulative `momentum_story.sparkline_votes` payload, bounded history, site title, tagline, receipt logo, header controls, heat stamps, five-stroke tally icon, deal copy, filters, pagination, Keep Tabs behavior, and Since You Were Away behavior remain unchanged by this correction.

## Visual source

The approved layout reference is `C:\Users\wangb\.codex\generated_images\019fe93f-c7cd-7cd3-96a5-3de30bcd7b9f\exec-1d52f759-39a8-4c84-b85c-f188a827632d.png`.

The earlier Momentum reference used stepped interval-gain charts in the deal-card footers.

User feedback on 2026-08-11 superseded that stepped treatment and asked for a smoother trend shape plus a more cohesive use of the footer space.

The prior combined reference and implementation capture remains at `C:\Users\wangb\.codex\visualizations\2026\08\10\019fe93f-c7cd-7cd3-96a5-3de30bcd7b9f\momentum-step-comparison-final.png` as a historical baseline.

The prior desktop, mobile, and TV captures remain `momentum-step-same-latest.png`, `momentum-step-mobile-footer-360x640-final.png`, and `momentum-step-tv-1920x1080-final.png`.

The earlier card-layout comparison and responsive captures remain stored beside these files as `deal-card-comparison-final.png`, `deal-card-desktop-final.png`, `deal-card-mobile-360x640-final.png`, and `deal-card-tv-1920x1080-final.png`.

## QA passes

The first desktop comparison confirmed the selected split-ledger hierarchy, compact 16:9 image stage, original title and logo, original heat stamps, original tally icon, and a single quieter top ribbed edge.

The first responsive pass found that long membership conditions could form an awkward word stack inside the narrow value column.

The condition copy was moved into the descriptive ledger column, while price, discount, tally icon, and vote count remained grouped in the value column.

The earlier second pass confirmed six rendered cards, six original tally icons, six heat-stamp variants, five eligible Momentum charts, and one intentional no-chart state without an empty layout hole.

The final alignment pass confirmed an equal 13.6-pixel footer inset across the first three cards despite different title lengths.

At the same 371.46-pixel card width, the representative card height decreased from 503.5 pixels to 370.27 pixels, a 26.5 percent reduction.

The earlier 360 by 640 9:16 pass rendered a 312.8-pixel-wide card with a fluid two-column ledger, a wrapping footer, and no horizontal overflow.

The earlier forced-TV 1920 by 1080 pass retained the TV class, readable tally and rate sizing, fluid ledger columns, wrapping footer, and no horizontal overflow.

The final desktop comparison preserved the exact title `I'LL HAVE WHAT YOU'RE HAVING`, the `/assets/logo-mark.svg` logo source, the existing heat-stamp treatments, and the existing tally SVG on every card.

The first Momentum comparison reproduced the live defect: cumulative vote totals were normalized independently per card into a 108 by 16 pixel line, so unrelated deals appeared to share the same generic rise.

The corrected renderer derives only adjacent gains from the existing cumulative buckets and uses a shared, capped scale across the accepted snapshot.

A post-deploy production check found that a two-tally minimum scale could clip common three-tally gains, making real `-1, 3, 3` and `1, 3, 1` histories look identical.

The shared positive scale now has a five-tally floor, preserving visible resolution across common one-to-five tally movements while the percentile cap still limits true outliers.

The smooth-trend correction preserves the same interval-gain model and shared scale while replacing horizontal and vertical steps with monotone cubic curves whose control points stay inside each adjacent sample range.

Rising, cooling, and flat examples are visibly distinct at rendered card size without curve overshoot, while missing observations still split the line and fill instead of being bridged.

Leading null buckets no longer compress a short usable trend against the right edge, but internal gaps retain their relative spacing and remain disconnected.

The chart now renders inside the same grid module as the delta, with the numeric change above `SINCE LAST COUNT` and the plot consuming the remaining width beside it.

In the desktop fixture, the lower footer decreased from about 80.9 pixels to 52 pixels while the chart widened from 136 pixels to about 145.8 pixels.

The 360 by 640 pass rendered the footer on one row with a roughly 164.4 by 52 pixel chart and no page or card overflow.

The 640-pixel CSS viewport reflow proxy for 200 percent zoom kept the label and chart centered on one row with a roughly 130.8-pixel-wide chart and no page or card overflow.

The forced-TV 1920 by 1080 pass retained the TV class, readable delta context, a roughly 124.5 by 71.5 pixel chart, and no page or card overflow.

Search filtering reduced the four-card fixture to one matching card and one chart; clearing the filter restored four cards and four charts without duplicates.

The Momentum chart retains `role="img"`, a unique generated accessible title, `focusable="false"`, optional omission when no adjacent interval exists, and no hover, animation, storage, or network behavior.

Forced-colors styling removes the translucent area and retains the smooth curve, baseline, and endpoint markers with system colors.

The final local browser pass reported no console errors.

## Verification

`node site/tests/deal-card-layout.test.js` passed.

`node site/tests/momentum-story.test.js` passed.

`node site/tests/app-helpers.test.js` passed.

`npm.cmd --prefix site test` passed the complete auto-discovered frontend suite.

`npm.cmd --prefix site run build` passed and regenerated the local static preview.

The built local preview was inspected directly at desktop, 360 by 640 mobile, 640-pixel reflow proxy, and forced-TV 1920 by 1080 viewports; no P0, P1, or P2 visual issue remained.

final result: passed
