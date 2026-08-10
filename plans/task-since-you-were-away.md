# Task SYA: Since You Were Away

Status: Approved.

Readiness: **Ready to build.**

This task is independently implementable after the approved foundation in [parallel-feature-implementation-contract.md](./parallel-feature-implementation-contract.md) lands.

## Decision and evidence status

Confirmed by the user:

- The feature must use the current infrastructure and no-cost model.
- It must be planned separately, reviewed before implementation, and be safe to build alongside the other two features.

Supported by repository evidence:

- The browser already receives a complete validated latest snapshot and replaces it only when the publication version changes.
- Each deal already includes the thread ID, votes, heat, title, URL, store, price, and posted time needed for an endpoint comparison.
- Browser-native IndexedDB can keep a bounded accountless baseline and serialize read/write transactions across tabs without a new service or dependency.

Approved product decisions:

- The product feature and visible UI heading are both “Since You Were Away.”
- The briefing shows category counts and the three largest positive vote movers.
- New, Heated up, and Cooled category buttons filter the current grid through the shared view API.
- “Left the frontpage” is a count only because those deals are absent from the current grid.
- A baseline older than exactly three days (72 hours) is silently replaced rather than presenting a nearly complete frontpage turnover as a useful briefing.
- A displayed briefing remains until the user dismisses it or a later visibility-return comparison replaces it.
- If IndexedDB is unavailable, blocked, or over quota, disable only this feature instead of falling back to a non-atomic store.
- No client analytics are added in the MVP.

## Goal Mode launch block

Use this block after the approved foundation commit SHA is recorded.

### Objective

Implement Since You Were Away as a pure client-side feature that compares the latest validated full frontpage snapshot with the last snapshot that was visibly acknowledged by the same browser.

Show a truthful, dismissible briefing for new deals, higher and lower heat tiers, the largest positive vote movers, and deals that left the frontpage.

Persist only a compact, strictly validated, bounded baseline.

### Required inputs

- The approved decisions in this plan.
- A `product-review` verdict of pass on the revised plan.
- The reviewed foundation commit implementing `window.DealsVelocityApp`.
- A worktree created from that exact foundation commit.

### Terminal condition

The goal is complete only when the feature works through the built product, all acceptance criteria and relevant tests pass, storage and visibility failure paths are exercised, the final diff is reviewed, and no external deployment is performed.

### Stop and request direction when

- The foundation API differs from the frozen contract.
- A requested behavior would imply complete event history rather than a two-snapshot comparison.
- Correctness would require a backend, account, feature-initiated data/API/snapshot request after static assets load, dependency, or paid service.
- A shared foundation file must change and the integration owner has not authorized and taken ownership of that edit.

## Product objective

Make a return visit immediately useful by explaining what differs from the last count the user actually saw.

Completion is observable when a first visit seeds silently, a later return shows one accurate briefing, and normal live polling does not produce repetitive catch-up messages.

## Exact comparison semantics

Every comparison uses `thread_id` over the full unfiltered snapshots.

- **New now:** Present in the current snapshot and absent from the baseline.
- **Left the frontpage:** Present in the baseline and absent from the current snapshot.
- **Heated up:** Present in both snapshots, both heat labels are known, and the current label ranks higher.
- **Cooled:** Present in both snapshots, both heat labels are known, and the current label ranks lower.
- **Biggest movers:** Present in both snapshots with a positive vote difference, ordered by difference descending and then by current snapshot order, with at most three shown.

The heat order is `warming < hot < surging < blazing < on fire < inferno`.

A null heat value is unknown and is not treated as a tier below warming.

Categories may overlap for a continuing deal.

The feature reports endpoint differences only.

It cannot observe a deal that both appeared and left between the two compared snapshots.

The product must say “left the frontpage” and must never say or imply “expired.”

## Compact IndexedDB contract

Database: `deals-velocity-since-away-v1`.

Open version: `1`.

Object store: `baselines` with the out-of-line key `current`.

```json
{
  "schema": 1,
  "publication": "<64-character lowercase publication hash>",
  "scrapedAt": "<validated UTC snapshot timestamp>",
  "acknowledgedAt": "<UTC browser timestamp>",
  "deals": [
    ["<thread_id>", 123, "hot"],
    ["<thread_id>", 45, null]
  ]
}
```

Validation rules:

- `schema` equals `1`.
- `publication` matches the current publication-version format.
- `scrapedAt` and `acknowledgedAt` are valid timestamps.
- `deals` contains no more than 1,000 unique IDs.
- Each tuple contains exactly one nonempty ID of at most 128 Unicode code points, one safe-integer vote count, and one allowed heat label or null.
- The complete UTF-8 JSON serialization is no more than 256 KiB before acceptance or write.
- No title, URL, image, search, rule, notification credential, or personal information is stored.
- Malformed, duplicate-ID, overlong-ID, or oversized state is treated as absent and atomically replaced by the next valid visible snapshot.
- Same-version data produces no briefing.
- An incoming snapshot with an older `scrapedAt` neither compares nor overwrites a newer stored baseline.
- Equal `scrapedAt` with different publication hashes is an ambiguous conflict: it neither compares nor writes and waits for a later timestamp.
- Baseline age is measured as the current acknowledgement time minus the stored `acknowledgedAt`; an age greater than `72 * 60 * 60 * 1000` milliseconds is stale, while an age equal to 72 hours remains eligible for comparison.
- A stale baseline is treated as absent and atomically replaced by the current compact baseline without rendering a briefing.
- IndexedDB open, blocked, version-change, read, write, transaction-abort, corruption, security, or quota failures disable only this feature and release its view ownership.
- No localStorage fallback is allowed because it cannot provide the cross-tab atomicity promised here.

## Atomic acknowledgement operation

Every visible acknowledgement runs one read/write transaction scoped to `baselines`.

Within that transaction, the feature reads `current`, validates it, applies the approved 72-hour age gate, compares its timestamp/version with the incoming compact baseline, conditionally writes the newer baseline, and records the prior valid non-stale baseline used for the briefing.

The transaction must commit before the feature renders a briefing or treats the snapshot as acknowledged.

IndexedDB serializes competing read/write transactions on the same store, so the second tab observes the first tab's committed value before deciding whether it may write.

No storage read or comparison outside that transaction may authorize a write.

The feature closes its connection on `versionchange`, handles `blocked` explicitly, and disables itself after an abort rather than retrying indefinitely.

## Visibility and acknowledgement semantics

1. The feature subscribes to the shared validated-snapshot API.
2. The first callback in a visible document runs the atomic acknowledgement operation.
3. With no valid baseline, the transaction stores the current compact baseline and the feature shows nothing.
4. With a valid older baseline, the transaction writes the current baseline and returns the prior one; after commit, the feature calculates and renders the briefing.
5. Later polling callbacks in the same visible session use the same transaction but advance the baseline silently.
6. A snapshot received while the document is hidden is retained in memory but does not open a transaction or advance storage.
7. On visibility return, the latest cached snapshot is acknowledged once and rendered when meaningful after commit.
8. Same, older, or equal-time-conflicting snapshots do not write or render.
9. A displayed briefing remains until dismissed or replaced by a later visibility-return comparison.
10. The feature never moves focus automatically.

## UI behavior

- Insert a compact section between the status rail and ticket grid without editing the shared HTML shell.
- Use “Since You Were Away” as the visible section heading.
- Use supporting copy such as “Compared with the last count you saw” to make the two-snapshot scope explicit without changing the approved heading.
- Hide the section when there is no meaningful difference.
- Use a polite live region for the one-line summary and avoid announcing each individual deal.
- Provide a keyboard-operable dismiss button.
- Show nonzero counts for New, Heated up, Cooled, and Left the frontpage.
- Let a direct New, Heated up, or Cooled selection call `setVisibleThreadIds("since-away", ids, { "resetPage": true })`.
- If a later visibility-return briefing replaces the current briefing while the same category is active, update its IDs with `{ "resetPage": false }` so a valid page is preserved and an invalid page is clamped.
- If that replacement has no IDs for the active category, clear Since Away ownership instead of leaving a hidden empty filter.
- Indicate the active view and provide a clear action using `clearVisibleThreadIds("since-away")`.
- Dismissing the briefing first clears any Since Away-owned view so the grid cannot remain invisibly constrained.
- Deactivate the Since Away selection if another feature takes shared view ownership.
- Show at most three current deal titles and vote gains under Biggest movers using DOM APIs and `textContent`.
- Do not add animation beyond existing reduced-motion rules.

## Scope

- Pure comparison, IndexedDB transaction, visibility, and UI logic in a dedicated feature module.
- Dedicated plain CSS and focused tests.
- Integration only through the approved shared browser API and automatically discovered feature assets.
- Responsive, keyboard, screen-reader, storage-failure, hidden-tab, and multi-tab hardening.

## Non-goals

- Complete event history while the user was absent.
- Server-side history queries or downloads of retained public snapshots.
- Cross-device sync, accounts, sign-in, or cloud persistence.
- Expiration, retailer availability, or price-change claims.
- Push notifications.
- New analytics collection.
- Edits to the scraper, Supabase, notification code, generated `site/dist`, or shared foundation files.

## Risk and gate register

| Risk | Gate or mitigation |
|---|---|
| The name implies complete history | UI copy explicitly says “Compared with the last count you saw,” and the endpoint semantics above are acceptance criteria. |
| Hidden polling erases the useful baseline | Hidden-document snapshots never write storage, and visibility-return tests must pass. |
| Another tab regresses the baseline | One IndexedDB read/write transaction reads, compares, and conditionally writes the `current` record; concurrent-tab ordering and abort cases are tested. |
| State is technically bounded by count but not by bytes | IDs are capped at 128 Unicode code points, tuples at 1,000, and the complete UTF-8 record at 256 KiB before acceptance/write. |
| Corrupt or unavailable storage breaks the app | Every IndexedDB operation is guarded, no weaker fallback is used, and the module fails closed and releases its own view without affecting the core list. |
| Old baselines create an unhelpful full turnover | A baseline more than 72 hours old, measured from its validated `acknowledgedAt` to the current acknowledgement time, is treated as absent and atomically reseeded without a briefing. |
| Parallel feature views fight or polling moves pages | The shared API has an exact owner callback; direct activation resets the page, while same-owner briefing replacement preserves/clamps it. |
| The briefing distracts or steals focus | It appears only for nonzero changes, uses a polite summary, and never moves focus. |
| The feature adds cost | Only browser-local IndexedDB and bounded same-origin feature assets are used; no backend, server database, dependency, scheduled job, provider, or data/API request is added. |

## Walking skeleton

The first production-shaped slice must:

1. Receive a validated snapshot through the shared API.
2. Validate and atomically seed or advance the compact IndexedDB baseline.
3. Calculate only New and Left counts.
4. Render a plain dismissible section.
5. Commit the newer baseline before rendering.
6. Prove first-use, newer-return, same-version, malformed/oversized storage, transaction abort, and storage-failure behavior.

Heat changes, movers, view filtering, visibility handling, and final styling follow only after that slice passes.

## Executable work packages

### SYA-01 — Freeze fixtures and pure comparison contracts

- **Outcome:** Deterministic fixtures and pure functions define baseline normalization, ordering, bounds, and every comparison category.
- **Why now:** Truthful semantics and bounded storage are the highest-value dependencies for the UI and state orchestration.
- **Scope:** Add fixtures for first use, same version, older version, equal-time hash conflict, new, left, heat changes, null heat, vote changes, ties, duplicate IDs, 128-code-point ID boundaries, 256 KiB boundaries, malformed state, and baselines just below, exactly at, and just above the approved 72-hour age boundary.
- **Non-goals:** DOM, visibility, storage writes, or styling.
- **Inputs and dependencies:** Approved decisions and the foundation snapshot descriptor.
- **Interfaces:** The exact IndexedDB record, validation, ordering, and comparison contracts in this plan.
- **Implementation notes:** Keep comparison O(current plus baseline) and use current snapshot order for mover ties.
- **Acceptance criteria:** Hand-calculated fixtures cover every category, overlap, boundary, and rejection path.
- **Verification:** Run the focused Node test directly and through automatic test discovery.
- **Handoff:** Frozen pure functions and fixtures to SYA-02.

### SYA-02 — Deliver the visible-return walking skeleton

- **Outcome:** First use seeds silently and a later visible return produces one correct New/Left briefing without affecting the deal list.
- **Why now:** This proves the complete browser journey before adding state-management breadth.
- **Scope:** Implement the feature entry, guarded IndexedDB open and atomic acknowledgement transaction, initial subscription behavior, basic section, and dismiss action.
- **Non-goals:** Heat changes, movers, external view filtering, hidden-tab handling, or visual polish.
- **Inputs and dependencies:** SYA-01 and the reviewed foundation commit.
- **Interfaces:** `subscribeSnapshots`, `getCurrentSnapshot`, database `deals-velocity-since-away-v1`, store `baselines`, and key `current`.
- **Implementation notes:** Build user-visible content through DOM APIs and `textContent`; perform read/compare/write in one read/write transaction; and render only after commit.
- **Acceptance criteria:** First use, newer return, same version, older snapshot, equal-time conflict, corruption, blocked/open/version-change/abort/quota errors, and dismiss behavior match this plan without localStorage fallback.
- **Verification:** Focused VM/DOM harness plus the full frontend suite and production build.
- **Handoff:** Passing walking skeleton to SYA-03.

### SYA-03 — Complete state semantics and useful views

- **Outcome:** The briefing includes heat changes and movers and remains correct across polling, visibility changes, tabs, and competing feature views.
- **Why now:** These are the differentiating behaviors and the highest state-concurrency risks.
- **Scope:** Add heat ranking, mover ordering, silent visible polling, hidden caching, visibility return, serialized cross-tab transactions, category view activation/update, and ownership synchronization.
- **Non-goals:** Complete history, left-deal detail storage, backend persistence, or analytics.
- **Inputs and dependencies:** Passing SYA-02 and the shared external-view API.
- **Interfaces:** Owner ID `since-away`, the exact resetting/non-resetting view calls, and feature-prefixed IndexedDB, DOM, and CSS names.
- **Implementation notes:** Left-frontpage deals remain a count because the compact baseline intentionally retains no display content.
- **Acceptance criteria:** Hidden polling preserves the prior baseline, return compares exactly once, serialized competing transactions cannot regress storage, abort disables the feature, and view ownership/page behavior transfers cleanly.
- **Verification:** Deterministic fake visibility, fake clock, dependency-free fake IndexedDB transaction scheduler, competing-tab interleavings, aborts, and exact view-owner callback tests.
- **Handoff:** Functionally complete module to SYA-04.

### SYA-04 — Accessibility, visual, and integrated verification

- **Outcome:** A release-ready client-only feature that remains isolated from every existing journey and the other parallel modules.
- **Why now:** Functional correctness does not prove the summary is understandable or non-disruptive.
- **Scope:** Final responsive styling, accessibility states, failure isolation, built-app exercise, full test run, and diff review.
- **Non-goals:** Deployment, analytics, unrelated visual fixes, or another feature's behavior.
- **Inputs and dependencies:** Passing SYA-03 and any other completed feature branches available to the integration owner.
- **Interfaces:** No new interface beyond the approved foundation API.
- **Implementation notes:** The feature module injects one deduplicated link to its own stylesheet and cleans up only its own view ownership.
- **Acceptance criteria:** The UI is understandable at mobile, desktop, and TV sizes, dismiss is keyboard accessible, no focus is stolen, and module failure leaves the core app intact.
- **Verification:** Focused tests, `npm --prefix site test`, `npm --prefix site run build`, local built-app journeys, browser console/network inspection, `git diff --check`, and final status/diff review.
- **Handoff:** Verification evidence and release-readiness input to the integration owner.

## Exclusive file ownership

This goal owns:

- `site/public/features/since-you-were-away.js`
- `site/public/features/since-you-were-away.css`
- `site/tests/since-you-were-away.test.js`
- optional feature-local fixtures under `site/tests/fixtures/since-you-were-away/`

This goal must not edit:

- `site/public/app.js`
- `site/src/index.html`
- `site/src/input.css`
- `site/scripts/copy-assets.js`
- `site/package.json`
- `README.md`, which is consolidated by the integration owner from feature handoff notes
- scraper, Supabase, notification, or generated `site/dist` files

If an unavoidable foundation change is discovered, the feature agent records an integration request and continues with feature-local work rather than taking shared ownership.

## Acceptance criteria

1. First use atomically seeds a valid compact IndexedDB baseline and shows no synthetic activity.
2. A newer visible return with a baseline no more than 72 hours old shows one briefing with exact endpoint comparison counts; a baseline older than 72 hours is atomically reseeded without a briefing.
3. Same, older, or equal-time-conflicting data produces no briefing and cannot regress storage.
4. New, left, heated, cooled, overlapping, null-heat, and mover rules match the approved fixtures; the briefing renders their category counts plus at most three named biggest movers.
5. Visible polling advances silently.
6. Hidden polling does not acknowledge unseen data.
7. Visibility return compares the latest cached snapshot once.
8. Serialized competing read/write transactions prove another tab cannot overwrite a newer baseline with an older snapshot.
9. More than 1,000 IDs, an ID longer than 128 Unicode code points, a record over 256 KiB, corruption, blocked/open/version-change/abort/security/quota failure, or missing IndexedDB cannot affect the core application; no localStorage fallback is used.
10. The New, Heated up, and Cooled category buttons filter the grid through the shared view API, compose with existing controls, reset only on direct selection, preserve/clamp on same-owner briefing replacement, and release ownership on clear, dismissal, empty replacement, failure, or takeover.
11. The briefing never claims expiration or complete history.
12. After bounded same-origin feature JavaScript/CSS loading, the feature initiates no data/API/snapshot/third-party request and adds no infrastructure or dependency.
13. The visible heading is “Since You Were Away,” the briefing remains until dismissed or replaced by a later visibility-return comparison, and keyboard, screen-reader, mobile, desktop, reduced-motion, and TV-display checks pass.
14. The focused tests, complete frontend suite, production build, and final diff review pass.

## Verification matrix

- Pure unit tests: record validation, 128-code-point and 256 KiB bounds, diff categories, mover ties, null heat, the just-below/exactly-at/just-above 72-hour age boundary, and timestamp/hash ordering.
- State harness: first load, reload, same snapshot, visible poll, hidden poll, visibility return, dismiss, blocked/open/version-change/abort/quota exceptions, and every two-tab transaction interleaving.
- Shared API harness: direct reset, same-owner preserve/clamp, identical-set no-op, immediate ownership callback, ownership replacement, clear behavior, and current-snapshot subscription.
- User journey: load, apply existing search/time/sort controls, open a catch-up category, clear it, paginate, dismiss, and receive a silent newer snapshot.
- Accessibility: named section, polite summary, keyboard dismiss, visible focus, no focus theft, and non-color-only status.
- Visual: narrow phone, tablet, desktop grid, high zoom, reduced motion, and `?tv=1`.
- Cost: browser network inspection accounts for the bounded same-origin feature JavaScript/CSS assets and confirms no feature-initiated data/API/snapshot/third-party request after they load.

## Rollout and rollback

- Rollout is soft because every browser initially seeds and sees no briefing.
- No migration, backfill, secret, environment variable, or operational job is required.
- Roll back by removing the feature entry files in a normal source change.
- The inert foundation API may remain.
- The versioned IndexedDB database may remain harmlessly because it is browser-local and strictly bounded.
- If the feature returns after a long rollback, increment the database/schema version or deliberately approve reuse.
- Deployment remains separately authorized.

## Feedback and learning loop

Functional completion proves correctness but does not prove retention improvement.

The MVP should gather qualitative feedback on whether users understand the comparison, trust the counts, and distinguish “left the frontpage” from “expired.”

Failure signals are repeated briefings, surprising baseline resets, misleading counts, focus disruption, or confusion about historical completeness.

Without returning-user feedback, the product outcome remains inconclusive and should not be described as a retention win.

## Resolved decisions

1. The product name and visible heading are “Since You Were Away.”
2. The briefing shows category counts plus three named biggest movers.
3. The baseline age gate is exactly three days: records older than 72 hours are atomically reseeded without a briefing, while records exactly 72 hours old remain eligible for comparison.
4. New, Heated up, and Cooled category buttons filter the main grid through the shared view API; Left the frontpage remains count-only.
5. The briefing remains visible until dismissed or replaced by a later visibility-return comparison.
6. The MVP adds no analytics collection.

## Copy/paste Goal Mode objective

```text
Implement the approved Since You Were Away vertical slice in deals-velocity-site from the reviewed parallel-feature foundation commit.

Use only a standalone feature module, feature CSS, focused tests, the shared window.DealsVelocityApp snapshot/view API, and the bounded browser-local IndexedDB baseline contract.

Compare the latest validated full snapshot with the last visibly acknowledged snapshot using the exact New now, Left the frontpage, Heated up, Cooled, and Biggest movers semantics in plans/task-since-you-were-away.md.

Treat null heat as unknown, report endpoint differences only, and never say or imply that a deal expired.

Use “Since You Were Away” as the visible heading, show category counts plus three named biggest movers, and keep the briefing visible until it is dismissed or replaced by a later visibility-return comparison.

Treat a baseline as stale only when the current acknowledgement time is more than 72 hours after its validated acknowledgedAt; atomically reseed stale baselines without a briefing, and keep a baseline exactly 72 hours old eligible for comparison.

Make the New, Heated up, and Cooled category buttons filter the main grid through the shared view API; keep Left the frontpage count-only.

Add no analytics collection.

Perform every acknowledgement as one IndexedDB read/write transaction over the current baseline, commit before rendering, enforce the 1,000-ID, 128-Unicode-code-point-ID, and 256 KiB bounds, and use no localStorage fallback.

Use page-resetting view calls only for direct category selection and page-preserving/clamping calls for same-owner briefing replacement.

After bounded same-origin feature JavaScript/CSS loading, initiate no data/API/snapshot/third-party request and add no backend change, server database row, account, dependency, analytics collector, scheduled job, or paid service.

Do not edit shared foundation files, scraper code, Supabase code, notification code, generated dist files, commit history, or deployment state.

Continue until every acceptance criterion and verification gate in the plan passes, the built user journey is exercised, the final diff is reviewed, and a release-ready handoff is produced.

If the frozen foundation API is insufficient, record the exact integration request and stop before changing shared files.
```
