# Deal card layout design QA

## Scope

The implementation changes only the deal card composition and card-specific styling.

The site title, tagline, receipt logo, header controls, heat stamp renderers and styles, five-stroke tally icon, deal wording, filters, pagination, Radar behavior, Since You Were Away behavior, and Momentum data model remain unchanged.

## Visual source

The approved layout reference is `C:\Users\wangb\.codex\generated_images\019fe93f-c7cd-7cd3-96a5-3de30bcd7b9f\exec-1d52f759-39a8-4c84-b85c-f188a827632d.png`.

The verified local implementation is available at `http://127.0.0.1:4181/?card-layout=option-2`.

The in-app browser comparison view placed the approved reference and a 1199 by 1030 implementation viewport together at `http://127.0.0.1:4181/qa-compare`.

The final combined comparison capture is `C:\Users\wangb\.codex\visualizations\2026\08\10\019fe93f-c7cd-7cd3-96a5-3de30bcd7b9f\deal-card-comparison-final.png`.

The final desktop, mobile, and TV captures are stored beside it as `deal-card-desktop-final.png`, `deal-card-mobile-360x640-final.png`, and `deal-card-tv-1920x1080-final.png`.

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

The Momentum chart retained its image role, generated accessible title, existing cumulative vote-history meaning, and optional omission behavior.

## Verification

`node site/tests/deal-card-layout.test.js` passed.

`node site/tests/momentum-story.test.js` passed.

`npm.cmd --prefix site test` passed the complete auto-discovered frontend suite.

`npm.cmd --prefix site run build` passed and regenerated the local static preview.

final result: passed
