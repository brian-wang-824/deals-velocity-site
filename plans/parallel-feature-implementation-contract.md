# Parallel feature implementation contract

Status: User-approved and awaiting final product review.

This contract makes the Momentum Story, My Deal Radar, and Since You Were Away plans independently executable after one behavior-neutral prerequisite lands.

It is not a fourth product feature.

The three independent feature tasks are:

- [Task MS: Momentum Story](./task-momentum-story.md)
- [Task DR: My Deal Radar](./task-my-deal-radar.md)
- [Task SYA: Since You Were Away](./task-since-you-were-away.md)

## Confirmed constraints

- All three features must stay within the current Python scraper, GitHub Actions, Supabase, static Render, vanilla JavaScript, and Web Push infrastructure.
- No feature may require a paid API, new hosted service, account system, production dependency, or paid product tier.
- Each feature needs its own reviewable task and must not begin implementation until its product decisions are approved.
- The three approved feature tasks must be able to run concurrently in separate worktrees.
- Commit, push, deployment, migration application, and other external changes remain separately authorized actions.

## Why a shared prerequisite is required

The current browser application centralizes data loading, filtering, rendering, and card markup in `site/public/app.js`.

The HTML shell, CSS source, asset copier, and test command are also shared files with explicit manifests.

Allowing three parallel agents to edit those files independently would create overlapping ownership and a fragile merge.

The smallest credible alternative is a behavior-neutral extension seam that lands once before the feature worktrees are created.

## Foundation readiness

Verdict: **Ready to build after this contract is approved.**

The foundation changes no user-facing behavior when no feature modules are installed.

### Required inputs

- User approval of this foundation contract and the three feature plans.
- A `product-review` verdict of pass on the user-revised planning set.
- A reviewed repository base with unrelated work identified and preserved.
- Explicit commit authorization before creating the foundation handoff commit.

### Terminal condition

The implementation portion is complete only when the behavior-neutral seam, feature loader, and test runner satisfy every acceptance criterion; the exact diff has been reviewed; all required verification passes; and no product feature, deployment, or production mutation has occurred.

After separate commit authorization, the integration owner creates one reviewed foundation commit, records its exact SHA, and uses that SHA as the only permitted base for the three feature worktrees.

### Stop and request direction when

- Preserving current behavior requires a public API beyond the contract below.
- The defensive snapshot copy cannot stay within the measured browser performance gate on the existing maximum-size fixture.
- Automatic asset or test discovery requires a production dependency or a second deal-data request.
- Existing tests do not run unchanged under deterministic discovery and the cause is not a defect in the new runner.
- A proposed change reaches the scraper, Supabase, notifications, a migration, or product-feature behavior.
- Commit authorization has not been provided when the reviewed implementation reaches the commit handoff step.

### Goal Mode objective: parallel feature foundation

Implement a behavior-neutral feature-extension seam for Deals Velocity so separately owned browser feature modules can consume validated snapshots and optionally constrain the visible deal IDs without editing the core application or shared build manifests.

Do not implement Momentum Story, My Deal Radar, or Since You Were Away in this goal.

### Foundation scope

1. Expose one frozen `window.DealsVelocityApp` API after the core script initializes.
2. Add a stable per-card `data-thread-id` attribute using the existing HTML escaping path.
3. Add automatic copying and loading for independently named files under `site/public/features/`.
4. Replace the explicit frontend test command chain with a dependency-free runner that discovers the existing and future `site/tests/*.test.js` and `site/tests/*.test.mjs` files in deterministic order.
5. Add focused tests proving that the default application behaves exactly as it does today when no feature uses the seam.

### Browser API contract

`window.DealsVelocityApp` exposes only these methods:

```text
subscribeSnapshots(listener) -> unsubscribe function
getCurrentSnapshot() -> null or read-only snapshot descriptor
setVisibleThreadIds(ownerId, threadIds, options?) -> void
clearVisibleThreadIds(ownerId) -> void
subscribeViewOwner(listener) -> unsubscribe function
```

The snapshot descriptor is:

```json
{
  "version": "<validated publication hash>",
  "scrapedAt": "<validated snapshot timestamp>",
  "deals": "<a defensive, deeply frozen clone of the validated full deal array>"
}
```

The API object, descriptor, deal array, each deal, and every nested JSON-compatible object or array are frozen.

The foundation creates one defensive clone only after a snapshot has passed existing validation and committed to core state, then deep-freezes it for all feature consumers.

The clone must not share mutable deal or nested-object references with core state.

`getCurrentSnapshot` returns that shared frozen descriptor, not a new clone on every call.

`subscribeSnapshots(listener)` requires a function, immediately invokes it with the current descriptor when one exists, then invokes it once for each newer validated and committed version.

Invalid, failed, unchanged, or superseded loads do not notify subscribers.

It returns an idempotent unsubscribe function.

One listener failure is caught and reported without preventing core rendering, another listener, or future delivery to that listener.

`ownerId` must match `^[a-z][a-z0-9-]{0,39}$`.

`setVisibleThreadIds(ownerId, threadIds, options)` accepts an array or set containing zero through 1,000 unique nonempty string IDs of at most 128 Unicode code points and an optional plain object whose only allowed property is `resetPage`.

`resetPage` defaults to `false` and must be a Boolean when supplied.

ID-set equality is order-independent.

Invalid listeners, owners, ID collections, IDs, counts, option types, or unknown option keys throw synchronously without altering the current descriptor, owner, ID set, page, or DOM.

The external ID set intersects with the existing posted-time and search filters before existing sorting and pagination.

Activating a new owner, including replacing another owner, always resets pagination to page one, rerenders, and emits an owner change.

A same-owner user activation passes `{ "resetPage": true }`, resets to page one, and rerenders when the normalized ID set changed.

A same-owner background refresh passes `{ "resetPage": false }`, preserves the current page when possible, and lets existing pagination clamp the page only if the filtered result count shrank below it.

A same-owner call with an identical normalized ID set is a no-op: it does not rerender, reset pagination, or emit an owner event regardless of `resetPage`.

`clearVisibleThreadIds` only clears the view when called by the active owner, resets pagination to page one, rerenders, and emits a change to null.

No external view is active by default.

`subscribeViewOwner(listener)` requires a function, immediately invokes `listener(ownerIdOrNull)` with the current owner, then invokes it once after each actual owner change.

Changing only the active owner's ID set is not an owner change.

The method returns an idempotent unsubscribe function, and listener exceptions are isolated and reported under the same policy as snapshot-listener exceptions.

### Feature loading contract

- The foundation copies the complete `site/public/features/` subtree into `site/dist/features/` without hand-listing individual feature assets.
- The build generates a deterministic same-origin JavaScript manifest from production feature entry files.
- The existing HTML shell loads a small feature loader after `app.js` and `notifications.js`.
- The loader loads entries in deterministic filename order, continues after an individual module fails, and never loads test or source-map files.
- Each feature owns its JavaScript and plain CSS files and may inject only its own stylesheet link.
- Feature modules must avoid optional chaining, nullish coalescing, and other syntax excluded by the existing TV-browser compatibility policy.
- Loading a feature may add only its bounded same-origin static JavaScript and CSS asset requests.
- After those static assets load, no feature may initiate a deal-data, snapshot, API, or third-party request unless its approved feature plan explicitly owns an existing endpoint interaction.

### Automatic test discovery contract

- A dependency-free Node runner executes every top-level `site/tests/*.test.js` and `site/tests/*.test.mjs` file in sorted order in a separate Node process.
- The runner stops on the first nonzero exit code and preserves the child output.
- Existing test files run unchanged under the new runner before feature work begins.
- Feature branches add uniquely named test files without editing `site/package.json`.

## Foundation risk and gate register

| Risk | Gate or mitigation |
|---|---|
| A feature mutates shared snapshot state | One defensive deep clone is deeply frozen, mutation attempts cannot affect core or another subscriber, and nested-reference tests are required. |
| Snapshot isolation adds visible latency | Against a 1,000-deal/two-mebibyte fixture, 20 warm production-build runs must keep added clone/freeze/dispatch work at or below 100 ms at p95 on the documented test machine and show no greater-than-200 ms added long task in the built browser; otherwise stop for direction. |
| Silent polling moves a user to page one | Activation and same-owner refresh have distinct reset semantics, identical sets are no-ops, and page preservation/clamping is tested. |
| Two features fight for the grid | One explicit owner exists, owner subscription semantics are frozen, and sequential activation/clear tests cover transfer. |
| A failing feature breaks startup | Static entries load deterministically and independently, callback exceptions are isolated, and an empty directory is inert. |
| Discovery skips or accidentally ships a test file | Build and test discovery rules are deterministic, top-level scoped, and exercised with fixture entries. |
| The seam broadens infrastructure or cost | The foundation owns no backend, migration, external request, dependency, service, or configuration change. |

## Foundation walking skeleton

1. Core accepts one existing fixture snapshot and commits it normally.
2. One fixture subscriber immediately receives a deeply frozen defensive descriptor.
3. A fixture view owner filters the existing grid, updates its IDs without a page jump, then clears ownership.
4. The build discovers one fixture feature entry and its stylesheet without a hand-maintained manifest entry.
5. The test runner discovers one fixture test while continuing to run every existing frontend test.
6. Removing all fixture features leaves the built application observably unchanged.

## Executable foundation work packages

### PF-01 — Freeze the snapshot and external-view seam

- **Outcome:** Independently owned features can consume immutable validated snapshots and coordinate one external grid view without editing core rendering.
- **Why now:** Every feature depends on this seam, and its state and pagination semantics must be stable before worktrees fork.
- **Scope:** Add the frozen API, one defensive deep clone per accepted snapshot, subscriber isolation, view-owner state, pagination semantics, safe card thread IDs, and focused core tests.
- **Non-goals:** Feature UI, feature data calculation, backend changes, a general plugin framework, or new core controls.
- **Inputs and dependencies:** Approved API contract and the current validated snapshot/render flow.
- **Interfaces:** The exact methods, callback payloads, validation limits, immutability rules, and reset semantics in this document.
- **Implementation notes:** Reuse existing escaping and validation paths; keep core state private; avoid syntax excluded by the TV-browser policy; and do not clone on each subscriber call.
- **Acceptance criteria:** Snapshot, mutation-isolation, listener-error, owner-transfer, identical-set, user-reset, background-refresh, page-clamp, clear, and unsafe-ID cases behave exactly as specified.
- **Verification:** Focused core tests, the existing frontend suite, and measured clone/freeze/render timing with the maximum-size fixture.
- **Handoff:** Frozen browser API implementation and performance evidence to PF-02 and the three feature tasks.

### PF-02 — Discover and isolate feature assets and tests

- **Outcome:** A feature can add uniquely named static assets and a top-level test without editing shared manifests.
- **Why now:** Parallel branches otherwise overlap in the HTML shell, asset copier, and package test command.
- **Scope:** Add deterministic feature copying, generated production-entry manifest, small loader, dependency-free test runner, and focused build/runner tests.
- **Non-goals:** Runtime package loading, remote modules, dynamic configuration, a production dependency, or loading test/source-map files.
- **Inputs and dependencies:** Passing PF-01 and current asset-copy/build conventions.
- **Interfaces:** `site/public/features/` to `site/dist/features/`, deterministic same-origin entry order, feature-local CSS injection, and sorted isolated test processes.
- **Implementation notes:** Generate artifacts through the documented build; never hand-edit `site/dist`; make empty discovery valid; and preserve child-process output and exit status.
- **Acceptance criteria:** Empty, valid, failing, test-only, source-map, and deterministic-order fixtures prove the loader and runner contracts, while all existing tests run unchanged.
- **Verification:** Focused build-config and runner tests, `npm --prefix site test`, `npm --prefix site run build`, and inspection of generated output.
- **Handoff:** Stable asset/test discovery to PF-03 and feature owners.

### PF-03 — Prove behavior neutrality and prepare the worktree base

- **Outcome:** The foundation is reviewed, fully verified, and ready to become the single base of three parallel feature worktrees.
- **Why now:** Passing component tests alone does not prove the untouched product journey or merge boundary.
- **Scope:** Exercise existing load/filter/sort/page/poll/error/focus/notification journeys, test the integrated seam, inspect exact scope and docs notes, and assemble the commit handoff.
- **Non-goals:** Any feature behavior, deployment, migration, push delivery, unrelated cleanup, or commit without explicit authorization.
- **Inputs and dependencies:** Passing PF-01 and PF-02 on the reviewed repository base.
- **Interfaces:** Existing browser behavior plus the approved foundation contract only.
- **Implementation notes:** Use maximum-size and malformed fixtures; account separately for bounded static feature assets and deal-data requests; preserve unrelated work.
- **Acceptance criteria:** Every foundation criterion passes, no feature product code is present, the diff matches owned paths, and the exact verification evidence is recorded.
- **Verification:** Focused and full suites, production build, built-app browser journeys, request inspection, `git diff --check`, and final status/diff review.
- **Handoff:** A ready-to-commit review bundle; after separate authorization, one foundation commit whose exact SHA is recorded for all three worktrees.

### Foundation acceptance criteria

1. The application has identical default loading, search, posted-window filtering, sorting, pagination, focus, error, and polling behavior when no external view is active.
2. A subscriber receives only complete validated snapshots after the core state swap.
3. A throwing subscriber cannot break the app or another subscriber.
4. External ID filtering composes with existing controls and cannot expose an ID absent from the current snapshot.
5. View ownership is deterministic when two feature modules activate in sequence.
6. Every rendered ticket has a safely escaped `data-thread-id` attribute.
7. An empty feature directory produces no user-visible change and no failed request.
8. A fixture feature is copied, loaded, and isolated from a second failing fixture feature in build tests.
9. The new test runner executes the complete current frontend suite.
10. Nested mutation attempts cannot change core state, the descriptor observed by another subscriber, or a later rerender.
11. Same-owner polling updates preserve the current page when valid and clamp it only when required.
12. View-owner subscribers receive the immediate owner and exactly one callback per actual owner change, with failures isolated.
13. Across 20 warm maximum-size runs, added clone/freeze/dispatch work is at most 100 ms at p95 on documented hardware and creates no greater-than-200 ms added browser long task, without changing current byte limits.
14. `python -m unittest discover -v`, `npm --prefix site test`, and `npm --prefix site run build` pass.

### Foundation file ownership

Only the foundation/integration owner may change these paths while the three feature tasks are active:

- `site/public/app.js`
- `site/src/index.html`
- `site/scripts/copy-assets.js`
- `site/package.json`
- `site/tests/app-data-loading.test.js`
- `site/tests/app-helpers.test.js`
- `site/tests/build-config.test.js`
- the new shared feature loader and test runner
- `README.md` for the final consolidated product and operational documentation

The feature plans must not change `site/src/input.css`.

Feature agents provide documentation notes in their handoffs, and the integration owner applies one consolidated `README.md` update after the branches merge.

Each feature instead owns a uniquely prefixed JavaScript entry, plain CSS file, focused tests, storage keys, DOM IDs, and backend paths described in its plan.

## Parallel launch sequence

1. Record the user's approved decisions in this contract and the three feature plans.
2. Run `product-review` against those exact revised artifacts and require a pass.
3. Implement and review the foundation goal without product-feature code.
4. Record the reviewed foundation commit SHA.
5. Create three worktrees from that exact SHA.
6. Start the three feature Goal Mode objectives concurrently.
7. Keep feature agents within their reserved paths and contracts.
8. Merge the completed feature branches one at a time through one integration owner.
9. Run the full integrated verification matrix after all three are present.
10. Run release readiness before any separately authorized deployment.

## Feature ownership map

| Track | Exclusive product-code ownership | Prohibited overlap |
|---|---|---|
| Momentum Story | `scraper/momentum.py`, the smallest required `scraper/velocity.py` change, momentum-specific Python tests, `supabase/functions/deal-data/`, `site/public/features/momentum-story.*`, momentum-specific frontend tests | Notification code, Radar migration, Since Away storage/module, shared foundation files |
| My Deal Radar | Radar migration, `supabase/functions/notifications/`, `site/public/notifications.js`, `site/public/features/deal-radar.*`, Radar-specific frontend tests | Scraper and deal-data publication logic, Since Away storage/module, shared foundation files |
| Since You Were Away | `site/public/features/since-you-were-away.*`, Since Away-specific frontend tests | Scraper, Supabase, notification code, shared foundation files |

Existing tests colocated with an exclusively owned backend may be updated by that backend's owner.

The integration owner reviews those updates and owns any unavoidable edit outside the reserved paths.

## Integrated verification gate

The integration owner must verify all of the following after the three branches merge:

- Feature loading order does not affect results.
- Activating a Radar view and then a Since Away view transfers external-view ownership cleanly.
- Same-owner Radar and Since Away snapshot refreshes preserve a valid current page and clamp only when their result set shrinks below it.
- Clearing the active view restores the existing search, time, sort, and pagination journey.
- Momentum enhancements reattach after any core rerender without duplicate DOM.
- A malformed or unavailable feature-local value disables only that feature.
- There is still one publication-pointer request per poll and one snapshot request only when the version changes.
- Apart from bounded same-origin static feature assets, Momentum and Since Away initiate no data request, while Radar uses only its approved existing notification endpoint interactions.
- Notification enable, edit, reconciliation, disable, and stale-installation recovery still work.
- First-snapshot clean-start behavior remains valid.
- Mobile, desktop, keyboard, reduced-motion, and TV-display checks pass.
- The Python suite, frontend suite, Edge logic tests, and production build pass from the merged tree.

## Rollback

The feature seam may remain when every feature is disabled because it is inert by default.

Each browser feature can be removed independently by removing its feature-owned entry files in a normal source change.

Backend rollbacks follow the feature-specific plans.

No generated `site/dist` artifact is edited directly.

## Copy/paste Foundation Goal Mode objective

```text
Implement only the behavior-neutral parallel feature foundation described in plans/parallel-feature-implementation-contract.md.

Expose the exact frozen window.DealsVelocityApp snapshot and namespaced external-view API, add safely escaped data-thread-id attributes to rendered tickets, add deterministic same-origin feature asset discovery/loading under site/public/features, and replace the explicit frontend test command chain with the approved dependency-free automatic test runner.

Create one defensive JSON-compatible snapshot clone only after existing validation and core-state commit, deeply freeze every nested object and array, share that frozen descriptor among feature consumers, and prove a consumer cannot mutate core state or another listener's view.

Implement the exact immediate subscribeViewOwner(ownerIdOrNull) callback contract and the distinct new-owner, same-owner user activation, same-owner background refresh, identical-set, page-clamp, and clear semantics in the plan.

Do not implement Momentum Story, My Deal Radar, Since You Were Away, or any other product behavior.

Add no production dependency, data/API/third-party request, backend change, migration, service, secret, environment variable, analytics, or paid capability.

Only bounded same-origin static JavaScript, manifest, and feature CSS asset loading is permitted.

Preserve every current loading, search, posted-window, sort, pagination, focus, polling, stale-snapshot, error, notification, mobile, and TV behavior when no feature activates the seam.

Continue until every foundation acceptance criterion passes, the full Python and frontend suites and production build pass, immutability/listener/view-owner/pagination isolation and maximum-size performance are tested, and the exact final diff is reviewed.

Do not commit, push, deploy, or start any feature implementation without separate authorization.

After explicit commit authorization, create one reviewed foundation commit, record its exact SHA, and use only that SHA as the base for the three parallel worktrees.
```
