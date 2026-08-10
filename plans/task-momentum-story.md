# Task MS: Momentum Story

Status: User-approved revision awaiting final product review.

Readiness: **Ready to build after the reviewed foundation lands.**

This task is independently implementable after the approved foundation in [parallel-feature-implementation-contract.md](./parallel-feature-implementation-contract.md) lands.

## Decision and evidence status

Confirmed by the user:

- The feature must use the current infrastructure and no-cost model.
- It must be planned separately, reviewed before implementation, and be safe to build alongside the other two features.
- The deal card must remain visually uncluttered.
- The visible enhancement is the sparkline alone; no Accelerating, Sustained, Cooling, pace-ratio, pending, legend, or explanatory text appears on the card.
- A non-cluttering SVG accessible name and native SVG title may describe the chart for assistive technology and supporting hover behavior.

Supported by repository evidence:

- The scraper already holds 48 chronological vote observations, approximately eight hours, in the private compact state.
- Velocity enrichment already creates a per-thread history from those observations.
- The current browser ignores additive deal fields it does not know.
- The Supabase publisher currently rejects unexpected deal fields, so its validator must become backward-compatible before the scraper publishes this feature.
- Existing immutable snapshot and combined-request byte limits must remain unchanged.

Approved implementation decisions:

- Publish cumulative votes in exactly 16 fixed thirty-minute buckets covering up to eight hours.
- Place one compact inline sparkline below the existing tally-delta row.
- Omit the enhancement when fewer than two bucket values exist.
- Break the plotted line across null buckets rather than implying continuous observation.
- Keep Momentum sorting, visible labels, interactive details, and analytics out of the MVP.

## Goal Mode launch block

Use this block only after the final plan review passes and the foundation commit SHA is recorded.

### Objective

Implement a bounded, accessible Momentum sparkline derived only from the existing compact vote history and render it as a visually text-free static enhancement on each eligible current deal card.

The implementation must remain backward-compatible, add no feature-initiated data/API/snapshot request after its bounded same-origin static assets load, add no infrastructure service, and preserve current heat, sorting, and card text behavior.

### Required inputs

- The user-approved sparkline-only presentation and bucketing decisions in this plan.
- A `product-review` verdict of pass on this revised plan.
- The reviewed foundation commit implementing `window.DealsVelocityApp` and stable ticket thread IDs.
- A worktree created from that exact foundation commit.

### Terminal condition

The goal is complete only when old and new snapshot shapes are accepted safely, scraper output matches the frozen bucketing fixtures, every eligible rendered card contains exactly one accessible sparkline and no new visible text, payload limits remain unchanged, all relevant suites and the built journey pass, the exact diff is reviewed, and no deployment is performed.

### Stop and request direction when

- The MS-01 fixture gate cannot reproduce the exact bucketing contract below.
- The bounded history causes a maximum-size fixture snapshot to exceed an existing byte limit.
- The chart cannot remain legible at current phone and TV card sizes without adding visible text or enlarging cards materially.
- Correctness would require another source request, a private-state schema expansion, a dependency, or a paid service.
- A shared foundation file must change and the integration owner has not authorized and taken ownership of that edit.

## Product objective

Let a user understand the recent shape of a deal's vote activity at a glance without adding another row of prose to an already dense card.

Completion is observable when the current immutable snapshot carries a bounded vote history derived from data already collected and every visible eligible card presents only the corresponding sparkline, without a feature-initiated data/API/snapshot request after static assets load.

## Exact public contract

`momentum_story` is one optional additive deal field.

```json
{
  "momentum_story": {
    "sparkline_votes": [null, null, 8, 10, 13, 14, 18, 22, 25, 31, 38, 46, 57, 69, 83, 101]
  }
}
```

Contract rules:

- `momentum_story` contains exactly the `sparkline_votes` property and no unknown property.
- `sparkline_votes` contains exactly 16 entries ordered oldest to newest.
- Each entry is a safe-integer cumulative vote count or null, matching the existing public vote contract.
- A null entry means the deal was not observed in that bucket.
- The final entry equals the current deal's vote count.
- The private compact-state schema remains version `1` and does not duplicate the public history.
- A deal with no `momentum_story` remains valid throughout rollout and rollback.
- Any malformed story or unrelated extra deal field is rejected by the Edge publisher.

## Exact bucketing semantics

Let `T` be the current snapshot's validated `scraped_at` timestamp.

- Build the series only from the current bounded compact list of at most 48 observations, whose final entry is the current observation.
- Use 16 fixed half-hour buckets spanning `[T - 8 hours, T]`.
- Buckets 0 through 14 are left-inclusive and right-exclusive.
- Bucket 15 is left-inclusive and includes `T` at its right boundary.
- For each bucket, use the chronologically latest observation in that bucket for the deal.
- A snapshot in which the deal is absent contributes no value and is not carried forward.
- Ignore observations outside the eight-hour window or after `T`.
- The current observation must populate bucket 15, so its value equals the current public vote count.
- Preserve null buckets so the browser can display gaps truthfully.
- Preserve raw downward corrections in cumulative votes; the feature makes no Accelerating or Cooling claim from them.

## Exact card behavior

- Render only one compact inline SVG sparkline below the current tally-delta row.
- Add no visible label, status word, pace ratio, numeric summary, legend, heading, pending message, tooltip control, or disclosure.
- Give the SVG `role="img"` and an accessible name through a unique SVG `<title>` referenced by `aria-labelledby`.
- Use title copy in this form: `Vote history over up to 8 hours, from 8 to 101 votes, 14 of 16 intervals observed.`
- The SVG title may appear as a native hover tooltip in supporting browsers, but no required interaction or meaning may depend on hover.
- Break line segments across null values and render small sample points so sparse nonadjacent observations remain visible.
- For a flat series, center the line vertically rather than producing invalid coordinates.
- Omit the entire enhancement when fewer than two non-null values exist.
- Add no focusable element, animation, chart dependency, modal, or custom tooltip.

## Scope

- A pure vote-history bucketing module and executable fixtures.
- The smallest integration into existing velocity enrichment.
- A backward-compatible optional-field validator in the existing deal-data Edge Function.
- A standalone feature module, plain CSS, and focused frontend tests.
- Idempotent card enhancement after search, sort, pagination, filtering, or silent snapshot refresh rerenders cards.
- Payload-size, accessibility, responsive, clean-start, missing-history, correction, and reappearance hardening.

## Non-goals

- Visible Momentum labels, status copy, ratios, confidence copy, legends, or numeric summaries.
- Accelerating, Sustained, Steady, Cooling, or other classification algorithms.
- Changing heat thresholds, heat badges, default server order, or existing card text.
- A new sort option, detail drawer, chart library, or interactive timeline.
- Another source scrape, per-deal request, retained public-history download, or client polling change.
- A private-state schema change, database migration, new bucket, endpoint, secret, or environment variable.
- Notification behavior changes, accounts, analytics, paid APIs, or production dependencies.
- Direct edits to generated `site/dist` or shared foundation files.

## Risk and gate register

| Risk | Gate or mitigation |
|---|---|
| The enhancement clutters already dense cards | The visible UI is one compact sparkline with no added words, numbers, controls, or legend. |
| A visual-only chart excludes nonvisual users | Each SVG has a deal-specific accessible title with time span, first/latest vote values, and observed-bucket count. |
| A native tooltip becomes required interaction | The path itself is the visible feature; the title is supplemental, and the SVG is nonfocusable. |
| Missing periods look continuous | Null buckets break the line and isolated observed values remain visible as small points. |
| A source correction is misrepresented as cooling demand | The raw downward change may appear in the chart, but no semantic classification or claim is generated. |
| Story data breaches current limits | The shape remains fixed at 16 nullable integers and worst-case serialized output is measured without raising limits. |
| UI density or chart size harms scanning | Phone, desktop, high zoom, and TV layouts must pass without materially increasing ticket height. |
| DOM enhancement duplicates after rerender | The feature uses thread IDs, idempotent markers, and a bounded observer over rendered cards only. |
| Feature code destabilizes core rendering | The standalone module consumes only the approved read API and fails closed on missing or malformed data. |
| Rollout ordering interrupts publication | The migration-free staged rollout and rollback order remain explicit and separately authorized. |

## Walking skeleton

For one fixture deal observed across several buckets:

1. A pure helper converts compact vote history into the exact sixteen-slot object.
2. Velocity enrichment adds the object without changing private state.
3. The Edge validator accepts both that object and a legacy deal without it.
4. The standalone feature receives a validated snapshot and enhances the matching rendered card with one SVG.
5. Missing or malformed optional data leaves the original card unchanged.
6. The SVG shows no visible text but exposes the approved accessible title.
7. The journey passes Python, Edge, frontend, and production-build verification.

## Executable work packages

### MS-01 — Freeze the bucketing contract with executable fixtures

- **Outcome:** One reviewed fixture set defines every bucket, null gap, boundary, correction, and omission outcome.
- **Why now:** The fixed series is the stable interface that lets producer, validator, and renderer proceed independently.
- **Scope:** Add hand-calculated first-observation, regular cadence, exact boundary, irregular cadence, missed scrape, long gap, reappearance, downward correction, out-of-window, duplicate-time rejection, and eight-hour cases.
- **Non-goals:** Production enrichment, DOM, styling, classification, or analytics.
- **Inputs and dependencies:** The exact bucketing and sparkline-only decisions in this plan.
- **Interfaces:** The exact optional `momentum_story` public contract.
- **Implementation notes:** Use absolute UTC timestamps and safe-integer votes; record expected bucket membership beside each fixture so tests do not duplicate an opaque implementation.
- **Acceptance criteria:** Every boundary has immediate-before/at/immediate-after coverage, every output has exactly sixteen entries, and the final slot equals current votes.
- **Verification:** Independently recalculate bucket membership and run the fixture tests without the production bucketer.
- **Handoff:** Frozen fixtures and a recorded internal gate decision to MS-02 and MS-03; stop for direction if fixtures contradict this approved contract.

### MS-02 — Publish a bounded backward-compatible history

- **Outcome:** New scraper output contains valid vote histories while the Edge continues accepting legacy deals without them.
- **Why now:** This supplies the chart without another request and removes the strict-schema rollout hazard.
- **Scope:** Add pure `scraper/momentum.py`, focused Python tests, minimal velocity-enrichment integration, and optional-field validation/tests in `supabase/functions/deal-data/`.
- **Non-goals:** State-schema changes, classifications, migrations, notification changes, new fetches, raised size limits, or dependencies.
- **Inputs and dependencies:** Passing MS-01 fixtures and current compact state.
- **Interfaces:** The exact `momentum_story.sparkline_votes` object; all existing public fields and state remain unchanged.
- **Implementation notes:** Treat a missing ID in a snapshot as absence rather than unchanged votes and calculate from raw timed observations before bucketing.
- **Acceptance criteria:** First observation, every fixture, legacy absence, valid history, malformed history, extra inner/outer fields, noninteger/unsafe values, final-vote mismatch, and worst-case payload tests behave exactly as specified.
- **Verification:** Focused momentum and velocity tests, complete Python discovery, existing/new deal-data Node tests, notification-logic regression tests, and measured serialized-size evidence.
- **Handoff:** Stable producer, validator, tests, and byte evidence to MS-04.

### MS-03 — Render an isolated sparkline-only card enhancement

- **Outcome:** Every currently rendered eligible card shows one compact accessible sparkline and no new visible text, while ineligible cards remain unchanged.
- **Why now:** It can proceed in parallel with MS-02 against the frozen contract.
- **Scope:** Add `momentum-story.js`, its own CSS, and focused tests under feature-owned paths; subscribe to snapshots; map by thread ID; and observe ticket-grid rerenders idempotently.
- **Non-goals:** Shared core edits, visible copy, chart dependencies, custom tooltips, interactions, controls, or network calls.
- **Inputs and dependencies:** Passing MS-01 and the reviewed foundation commit.
- **Interfaces:** `subscribeSnapshots`, `getCurrentSnapshot`, and `article.ticket[data-thread-id]`.
- **Implementation notes:** Validate the optional object locally, use DOM/SVG APIs rather than untrusted HTML, draw only adjacent non-null segments plus sample points, generate unique title IDs, and prevent observer mutation loops.
- **Acceptance criteria:** No visible label or ratio is added; exact paths/points and accessible titles render; malformed or missing data is ignored; rerenders never duplicate; and flat, sparse, corrected, or extreme safe-integer series produce finite SVG coordinates.
- **Verification:** Focused DOM/VM tests, full frontend suite, production build, phone/desktop/TV inspection, zoom/high-contrast/reduced-motion checks, card-height comparison, and browser request inspection.
- **Handoff:** Standalone module, stylesheet, tests, accessibility evidence, and card-density evidence to MS-04.

### MS-04 — Verify the integrated product and release gates

- **Outcome:** Legacy and new snapshots work through the built app without regressing publication, card density, controls, pagination, or notifications.
- **Why now:** Separately correct packages do not prove the complete user journey.
- **Scope:** Combine MS-02 and MS-03 on the reviewed foundation, execute the full verification matrix, inspect the exact diff, and prepare staged rollout/rollback evidence.
- **Non-goals:** Deployment, scheduler changes, unrelated cleanup, or another feature's behavior.
- **Inputs and dependencies:** Passing MS-02, MS-03, and the integration owner's current baseline.
- **Interfaces:** Existing pointer/snapshot flow, optional history field, and feature API only.
- **Implementation notes:** Frontend support may precede history production because absence is safe, and old frontends ignore the additive field.
- **Acceptance criteria:** Legacy snapshots look unchanged, new histories render one text-free chart, current controls/errors behave unchanged, notification processing ignores the additive field, current byte limits pass, and no new service/configuration surface exists.
- **Verification:** Full Python/Node suites, `npm --prefix site test`, `npm --prefix site run build`, built-app critical journey, console/request inspection, `git diff --check`, and final status/diff review.
- **Handoff:** Release-readiness evidence and exact unverified external steps to the authorized release owner.

## Exclusive file ownership

This goal owns:

- `scraper/momentum.py`
- the smallest required change in `scraper/velocity.py`
- `tests/test_momentum.py`
- momentum-specific fixtures and narrow updates to velocity/orchestration tests
- `supabase/functions/deal-data/logic.mjs`
- momentum-specific deal-data tests
- `site/public/features/momentum-story.js`
- `site/public/features/momentum-story.css`
- `site/tests/momentum-story.test.js`

This goal must not edit:

- notification functions, migrations, or notification client code
- Since Away or Radar modules, tests, storage, or CSS
- `site/public/app.js`, `site/src/index.html`, `site/src/input.css`, `site/scripts/copy-assets.js`, or `site/package.json`
- `README.md`, which is consolidated by the integration owner from feature handoff notes
- generated `site/dist` files

If an unavoidable foundation change is discovered, the feature agent records an integration request and continues with feature-local work rather than taking shared ownership.

## Acceptance criteria

1. Approved fixtures define every bucketing and rejection boundary.
2. Scraper output matches those fixtures using actual observation timestamps.
3. Compact state remains schema version `1`, bounded at 48 observations, and contains no public-history duplication.
4. Legacy deals without `momentum_story` and new deals with an exact valid history both pass the Edge validator.
5. Malformed histories and unrelated extra deal fields fail validation.
6. Existing snapshot and request byte limits remain unchanged and measured maximum output stays below them.
7. Missing, discontinuous, reappearing, flat, and corrected histories remain truthful through null gaps and raw points without semantic labels.
8. Eligible cards render exactly one accessible sparkline and no new visible text after every core rerender.
9. Missing or malformed optional browser data leaves the base card unchanged.
10. The enhancement adds no focusable element, animation, dependency, feature-initiated data/API/snapshot request after bounded static loading, configuration, or infrastructure surface.
11. Current search, posted-window, sort, pagination, polling, retry, stale-snapshot, clean-start, and notification behaviors remain intact.
12. Phone, desktop, high-zoom, and TV inspection confirms the chart remains legible without materially increasing card height.
13. Focused and full Python, Edge, frontend, and build verification passes.
14. The final diff is reviewed and unrelated work is preserved.

## Verification matrix

- Pure Python: exact bucket boundaries, gaps, absence, corrections, out-of-window filtering, current equality, and deterministic serialization.
- Velocity integration: first snapshot, current vote equality, current sort order, discount, and legacy calculations.
- Edge validation: absence, exact valid object, wrong type/key/length/nullability, noninteger/unsafe values, extra fields, and final-vote mismatch.
- Frontend unit: local validation, SVG path/points, null gaps, flat series, extremes, unique titles, exact accessible copy, no visible copy, and idempotence.
- Frontend integration: initial load, silent replacement, search, sort, posted window, page change, external view change, and loader failure.
- User journey: scan cards, use all current controls, change pages, receive new data, and confirm each chart remains aligned with the correct deal without extra prose.
- Accessibility and visual: phone, tablet, desktop, high zoom, high contrast, reduced motion, and `?tv=1`.
- Cost: only the bounded same-origin feature JavaScript/CSS assets are added; no feature-initiated data/API/snapshot request or storage/request-limit increase is allowed.

## Rollout and rollback

Rollout order after separate authorization:

1. Deploy the backward-compatible Edge validator.
2. Prove it still accepts the legacy scraper body.
3. Deploy the frontend feature, which remains dormant on legacy snapshots.
4. Release the new scraper producer.
5. Confirm two consecutive successful publications.
6. Inspect story coverage and serialized sizes after approximately one hour.
7. Inspect complete eight-hour sparklines after 48 successful observations.

Rollback:

- If publishing fails, stop emitting `momentum_story`; the prior immutable publication remains current.
- If presentation fails, remove the standalone feature entry; history data remains harmless to old clients.
- The backward-compatible Edge validator may remain.
- Revert the validator only after every producer has stopped sending the field.
- No database or private-state rollback is needed.
- Scheduler and deployment actions remain separately authorized.

## Feedback and learning loop

The no-cost MVP adds no click analytics or user tracking.

Operational evidence is publication success, unchanged runtime/byte limits, expected history coverage, only the bounded static feature assets, no feature-initiated data/API/snapshot request, and no console failure.

Qualitative feedback should answer whether the chart is immediately legible, adds useful confidence, and keeps the card feeling uncluttered.

Failure signals are charts users cannot interpret, gaps mistaken for zero votes, a noticeable increase in card height, or difficulty associating a chart with its ticket.

Without user feedback on legibility and usefulness, product value remains inconclusive even when implementation is correct.

## Approved product decisions

1. Show the sparkline alone with no visible Momentum label, ratio, status, legend, or pending text.
2. Use cumulative votes rather than velocity as the plotted measure.
3. Use 16 thirty-minute buckets covering up to eight hours.
4. Place the chart below the current tally-delta row.
5. Provide only a non-cluttering accessible SVG title/native tooltip description.
6. Omit the enhancement with fewer than two observed buckets.
7. Add no Momentum sort, interactive detail view, or analytics in the MVP.

## Copy/paste Goal Mode objective

```text
Implement the approved sparkline-only Momentum Story vertical slice in deals-velocity-site from the reviewed parallel-feature foundation commit.

Create and pass the MS-01 executable bucketing fixture gate, then use those fixtures and the exact optional momentum_story.sparkline_votes contract in plans/task-momentum-story.md as the source of truth.

Derive exactly sixteen fixed thirty-minute cumulative-vote buckets covering up to eight hours only from the existing 48 compact observations, preserving null gaps and raw downward corrections.

Keep private state schema version 1, preserve all current velocity/heat behavior, and do not raise existing snapshot or request limits.

Update the deal-data Edge validator to accept legacy absence and exact valid history objects while continuing to reject malformed histories and unrelated fields.

Implement the browser UI only in Momentum-owned feature files and consume the frozen window.DealsVelocityApp snapshot/card seam.

Render exactly one compact inline SVG per eligible card with no visible label, status word, ratio, number, legend, pending text, control, or animation.

Give each SVG the exact accessible-title behavior in the plan, break the path across nulls, and omit the enhancement when fewer than two values exist.

Missing or malformed optional data must leave the base card unchanged.

Add no migration, service, secret, environment variable, source/browser data request, account, analytics collector, dependency, paid API, or notification behavior.

Do not edit shared foundation files, another feature's files, generated dist files, commit history, or deployment state.

Continue until every acceptance criterion and verification gate passes, the built user journey is exercised, card density is compared at required viewports, the exact final diff is reviewed, and a release-ready rollout/rollback handoff is produced.

If fixtures cannot satisfy the bucketing contract or the history breaches existing byte limits, stop and report the evidence instead of weakening the contract.
```
