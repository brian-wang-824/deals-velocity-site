# Task DR: My Deal Radar

Status: Approved and ready to build.

Readiness: **Ready to build.**

This task is independently implementable after the approved foundation in [parallel-feature-implementation-contract.md](./parallel-feature-implementation-contract.md) lands.

## Decision and evidence status

Confirmed by the user:

- The feature must use the current infrastructure and no-cost model.
- It must be planned separately, reviewed before implementation, and be safe to build alongside the other two features.

Supported by repository evidence:

- Supabase already stores one private anonymous Push subscription per installation with management credentials and selected heat levels.
- The existing notification Edge Function already receives the complete published snapshot, compares heat transitions, queues durable payloads, retries transient failures, and deletes permanently invalid subscriptions.
- The notification client already handles stale endpoints, provisional credentials, timeouts, concurrent tabs, reconciliation, and global disable.
- Current deal snapshots already contain title, store, raw price text, numeric discount percentage, and heat.
- The raw `price` value is not a normalized checkout amount and includes offers such as multi-buy and purchase-condition text.

Approved by the user as the product contract:

- Support up to five rules per device.
- Use OR within keyword, store, and notification-heat lists and AND across filled criterion groups.
- Match keywords against the title and stores by exact normalized store name.
- Reject a deal when any exclusion appears in its title or store.
- Keep `minHeat` for the saved current-view filter.
- Use exact `notifyAt` heat levels for Web Push, preserving the current delivery and deduplication model.
- Default `notifyAt` to the rule's minimum heat when the user first enables push, while allowing additional exact levels.
- Match a maximum price only when the raw value is one unambiguous dollar amount.
- Keep the existing broad Alerts UI and add a separate Radar rule manager.
- Keep centralized click analytics out of the MVP.

The approved exact-heat push model is deliberate.

“Notify at or above a minimum exactly once for the lifetime of a rule and deal” would require additional per-rule delivery state and a more invasive outbox contract.

That alternative is outside the approved scope and would require a separate plan revision before implementation rather than being silently approximated.

## Goal Mode launch block

Use this block after the required `product-review` pass and the foundation commit SHA is recorded.

### Objective

Implement an accountless My Deal Radar that lets one browser create, edit, delete, persist, and activate up to five bounded deal rules and optionally synchronize only push-enabled rules to the existing private anonymous notification installation.

Matching future heat transitions must reuse the existing durable Web Push outbox and generate no duplicate delivery for the same installation, deal, and observed heat level.

### Required inputs

- The nine approved product decisions recorded in this plan.
- A `product-review` verdict of pass on the revised plan.
- The reviewed foundation commit implementing the snapshot and external-view API.
- A worktree created from that exact foundation commit.

### Terminal condition

The goal is complete only when local saved views and targeted push work through the built product, client/server matching is identical, all existing notification lifecycle guarantees remain intact, migration-first rollout and the bounded authorized rollback procedure are documented, every acceptance criterion and relevant suite passes, and no production mutation is performed.

### Stop and request direction when

- Maximum price is expected to mean actual checkout total rather than the strict simple-price rule below.
- The desired push semantic is minimum-threshold-once rather than exact observed heat levels.
- Client and server matchers cannot satisfy the same fixture corpus.
- The DR-01 fixture gate cannot reproduce the approved decisions in both runtimes.
- Any existing notification race, retry, reconciliation, or disable test regresses.
- Correctness would require an account, new delivery provider, extra scrape, paid API, production dependency, or public rule data.
- A shared foundation file must change and the integration owner has not authorized and taken ownership of that edit.

## Product objective

Turn the global deal counter into a personal monitoring tool without requiring an account.

Completion is observable when a user can save “Laptop bargains,” see only current matches, optionally select exact heat levels for targeted push, and receive one durable alert when a matching deal is first observed at or later rises into a selected heat.

## Local V1 contract

Storage key: `deal-radar-v1`.

```json
{
  "schemaVersion": 1,
  "activeRuleId": "<uuid-or-null>",
  "rules": [
    {
      "id": "<uuid>",
      "name": "Laptop bargains",
      "keywords": ["laptop", "thinkpad"],
      "stores": ["Lenovo", "Best Buy"],
      "excludeTerms": ["refurbished"],
      "maxSimplePriceCents": 100000,
      "minDiscountTenths": 200,
      "minHeat": "hot",
      "notifyAt": ["hot", "surging"]
    }
  ]
}
```

Bounds and validation:

- Maximum five rules.
- `id` is a UUID.
- `name` is trimmed and contains 1–40 characters.
- `keywords`, `stores`, and `excludeTerms` each contain 0–5 unique trimmed entries.
- Each term contains 1–40 characters and there are at most 15 terms across those arrays.
- `maxSimplePriceCents` is null or an integer from `0` through `100000000`.
- `minDiscountTenths` is null or an integer from `1` through `1000`, where `200` means 20.0%.
- `minHeat` is one allowed heat label.
- `notifyAt` contains zero or more unique allowed heat labels in canonical heat order.
- An empty `notifyAt` means the rule remains local only.
- At least one content, store, exclusion, price, or discount criterion is required in addition to name and heat.
- The complete serialized envelope is no more than 8 KiB.
- Unknown fields, malformed values, and future schema versions are rejected rather than coerced or truncated.
- Invalid existing local state is ignored but is not overwritten until the user explicitly saves a valid replacement.

## Remote V1 contract

Only rules with nonempty `notifyAt` are sent remotely.

The local `name` is never included in the remote projection.

```json
{
  "version": 1,
  "rules": [
    {
      "id": "<uuid>",
      "keywords": ["laptop", "thinkpad"],
      "stores": ["Lenovo", "Best Buy"],
      "excludeTerms": ["refurbished"],
      "maxSimplePriceCents": 100000,
      "minDiscountTenths": 200,
      "notifyAt": ["hot", "surging"]
    }
  ]
}
```

The `POST /subscribe` request gains an optional `radarRules` property containing that envelope.

The complete request body is limited to 32 KiB measured as received UTF-8 bytes before JSON parsing.

An oversized `Content-Length` or actual body returns `413` with a stable `request_too_large` code and performs no authentication or write.

The browser treats this client-validation response as final for the current save intent and does not automatically retry it; a later explicit edit/save may try again.

An omitted property from a legacy client preserves the existing remote Radar value.

An explicit empty V1 envelope clears targeted rules.

Supabase adds one private column:

```sql
radar_rules jsonb not null
default '{"version":1,"rules":[]}'::jsonb
```

The database constraint verifies top-level type, version, array type, no more than five rules, and no more than 8 KiB.

The Edge Function performs exact nested validation.

Rule criteria exist only in the private subscription row while that installation retains push-enabled Radar rules.

A successfully synchronized edit or clear replaces the prior remote projection, global disable or permanent endpoint cleanup deletes the subscription row, and no rule projection is copied into the delivery outbox, logs, or aggregate telemetry.

If synchronization fails, the previously acknowledged private projection can remain active until reconciliation succeeds; the client behavior below must expose that state rather than implying the alert change is complete.

Existing RLS, revoked anonymous access, service-role access, installation authentication, and management-secret hashing remain unchanged.

## Notification client adapter contract

The Radar module must not read notification credentials or mutate `PushSubscription` directly.

`site/public/notifications.js` exposes one frozen, sanitized adapter:

```text
window.DealNotifications.getPublicState() -> public state descriptor
window.DealNotifications.subscribeState(listener) -> unsubscribe function
window.DealNotifications.saveRadarRules(remoteEnvelope, options) -> Promise<public state descriptor>
```

The public state descriptor contains support, permission, enrolled/busy status, selected broad thresholds, the desired Radar envelope, the last successfully acknowledged Radar envelope, `syncStatus` (`synced`, `pending`, or `error`), and a sanitized error code.

It never exposes the installation ID, management secret, endpoint, encryption keys, or raw server error details.

`saveRadarRules` validates the exact remote envelope before entering the existing notification mutation lock.

`options.allowPermissionPrompt` is true only for the direct user action that enables a first targeted rule.

When permission or enrollment is required and that option is false, the method returns a stable `permission_required` outcome without prompting.

The adapter preserves current broad thresholds, uses the existing intent and reconciliation machinery, and publishes state changes to both the existing Alerts UI and Radar UI.

When both broad thresholds and remote Radar rules become empty, the adapter performs the existing global disable cleanup while leaving local Radar storage untouched.

## Local and remote synchronization semantics

- A local rule envelope is the user's desired state; the notification adapter's acknowledged envelope is the last state proven to be stored remotely.
- A local-only edit with no change to the remote projection saves locally and performs no notification request.
- A push-affecting create, edit, delete, or clear first validates and persists the local desired rule envelope, then submits its stripped remote projection through `saveRadarRules` and the existing mutation lock.
- The notification intent stores the desired remote envelope before the network mutation, so a timeout or transient failure remains reconcilable.
- On successful acknowledgement, `syncStatus` becomes `synced`, the acknowledged envelope equals the desired projection, and the UI may say the alert change is saved.
- On timeout, offline, transient server failure, or interrupted reconciliation, the local saved view remains usable, `syncStatus` is `pending` or `error`, and the UI states: `Alert change pending — your previous alert settings may still be active.`
- That warning remains visible while desired and acknowledged envelopes differ, including after a rule is deleted locally or its final `notifyAt` value is cleared.
- The UI provides an explicit Retry action and the next normal notification reconciliation/startup attempts the persisted desired intent again without prompting for permission.
- An automatic reconciliation never changes local rules, never creates a second writer, and never runs more than one notification mutation at a time.
- A stable validation failure such as `request_too_large` sets `error`, is not retried automatically, and requires an explicit corrected save.
- On module startup, Radar compares its current push projection with the adapter's desired and acknowledged envelopes; any mismatch is surfaced immediately and handed to the existing reconciliation path with `allowPermissionPrompt: false`.
- Global Disable retains its existing explicit lifecycle and status behavior; until its remote deletion succeeds, the UI must not claim that alerts are off.

## Matching semantics

All string comparison uses one documented trim, whitespace-collapse, Unicode-normalization, and case-folding function in both runtimes.

- Filled criterion groups are ANDed together.
- Keywords are ORed and match normalized title substrings.
- Stores are ORed and match the normalized store name exactly.
- Any exclusion substring in normalized title or store rejects the deal.
- A discount criterion requires numeric `discount_percentage` at or above the rule value.
- The browser and Edge compare `Math.round(discount_percentage * 10)` with `minDiscountTenths` to avoid binary floating-point boundary drift.
- Unknown discount fails a discount criterion.
- A maximum-price criterion accepts only a raw price containing one exact simple dollar amount such as `$24`, `$24.99`, or `$1,024.99` with optional surrounding whitespace.
- `from`, `starting at`, multi-buy, percentage-off, free, with-purchase, range, subscription, and any other ambiguous string are unknown and fail a maximum-price criterion.
- A saved view matches only when content criteria pass and current heat is at or above `minHeat`.
- A targeted push matches only when content criteria pass, the current heat is in `notifyAt`, and the global deal heat increased into that observed level.
- A deal with no prior global heat-state row is a first observation and counts as entering its current selected heat, preserving the existing broad-alert behavior; a rule that was already remotely active may notify.
- A heat level skipped between observations is not synthesized.
- Creating or enabling a rule does not generate a retroactive alert for a deal whose current heat is already recorded in global heat state; the next same-heat observation remains silent.
- Several Radar rules matching the same installation, deal, and observed heat produce one delivery with a generic Radar reason and aggregate match count, never rule names, IDs, or criteria.
- A broad heat alert and Radar match for the same installation, deal, and observed heat also produce one delivery with both reasons.
- The existing unique delivery key and durable replay behavior remain unchanged.
- A later observed selected higher heat may produce its own one-time delivery, matching the existing broad-alert model.

## Durable notification payload contract

Every newly enqueued payload includes only bounded generic metadata:

```json
{
  "source": "radar",
  "matched_rule_count": 2
}
```

`source` is exactly `threshold`, `radar`, or `both` and `matched_rule_count` is an integer from `0` through `5`.

The metadata is added alongside the existing notification title, body, URL, tag, and icon.

No rule name, rule ID, keyword, store criterion, exclusion, numeric criterion, or complete remote envelope enters `notification_deliveries.payload`.

The serialized Web Push payload must be no more than 3,500 UTF-8 bytes before enqueue and again before send.

The normal existing title/body/url/icon shape is retained when it fits.

If it does not fit, the builder deterministically uses a bounded generic heat title and `Matches your Deal Radar.` or the existing generic broad-alert body, then falls back to `/`, the default icon, and a bounded thread/heat tag as needed.

The final fixed fallback is guaranteed below the limit; an implementation must not enqueue or retry an oversized payload.

A push provider HTTP `413` marks that delivery `failed_permanent` with a sanitized `payload_too_large` code, retains the subscription, and is never retried.

Only endpoint-invalid `404` and `410` responses trigger the existing subscription deletion path; their current behavior is unchanged.

## UI and notification lifecycle behavior

- Add one feature-owned Radar button and dialog adjacent to the existing rail controls through the feature module.
- Keep the existing broad Alerts dialog and heat selections available.
- Show a rule list, editor, validation summary, current match count, push availability, and one active-view state.
- A direct user activation calls `setVisibleThreadIds("deal-radar", ids, { "resetPage": true })` and composes with existing search, time, sort, and pagination behavior.
- A later accepted snapshot recomputes an active rule and calls `setVisibleThreadIds("deal-radar", ids, { "resetPage": false })`, preserving a valid current page and allowing the core to clamp only when required.
- Clearing or deleting the active rule calls `clearVisibleThreadIds("deal-radar")`.
- A different feature taking view ownership visibly deactivates the Radar view without deleting the rule.
- Saving a local-only rule never requests notification permission or calls the Edge Function.
- Enabling any `notifyAt` value is an explicit user action and may request permission.
- Targeted-only subscriptions are valid with zero broad thresholds.
- Saving zero broad thresholds is valid while at least one Radar rule is remotely enabled.
- Global Disable stops both broad and Radar pushes but preserves local saved rules.
- Re-enabling targeted push later uses the existing enrollment and stale-endpoint recovery path.
- Unsupported browsers retain all local saved-view behavior and disable only push controls.
- Failed push-affecting edits never hide remote divergence: the rule editor displays the pending/error warning and the previously acknowledged criteria may continue to alert until reconciliation succeeds.

## Scope

- Bounded local and remote rule schemas.
- Binding client/server matching and price fixtures.
- Feature-owned saved-rule UI, local persistence, current snapshot matching, and shared-view integration.
- One additive private migration.
- Backward-compatible notification subscribe, reconcile, disable, matching, payload, and outbox integration.
- Existing notification concurrency, retry, stale endpoint, and global-disable hardening.
- Responsive, keyboard, focus, validation, unsupported-push, API-error, and zero-result states.

## Non-goals

- Accounts, cross-device sync, public sharing, or cloud-saved views.
- Retailer availability, expiration, checkout-total interpretation, or product-page scraping.
- Regex, nested boolean groups, categories, AI classification, or more than five rules.
- Retroactive push.
- Minimum-threshold-once push semantics unless the plan is revised.
- Email, SMS, another push provider, or paid API.
- Central click analytics or a new analytics service.
- A new production dependency or another deal-data request.
- Direct edits to generated `site/dist` or shared foundation files.

## Risk and gate register

| Risk | Gate or mitigation |
|---|---|
| Raw price text creates false matches | The strict parser accepts only one simple dollar value; ambiguous fixtures must return unknown. |
| A future request changes the approved exact-heat model to minimum-threshold-once | Exact observed `notifyAt` semantics are approved; any change requires a separate plan revision before implementation. |
| Browser and Edge matching drift | One binding fixture corpus must pass through both runtime adapters. |
| Preference sync weakens race safety | Extend the existing notification intent, lock, reconciliation, and credential lifecycle rather than adding a second writer. |
| A failed local edit silently leaves old remote criteria active | Desired and acknowledged envelopes are distinct public states; divergence persists visibly, warns that previous settings may still fire, and reconciles through the existing single-writer intent path. |
| Existing broad alerts regress | Legacy omitted `radarRules` preserves state, threshold-only rows remain valid, and the complete existing suite stays green. |
| Rule text becomes public, durable beyond need, or logged | Names stay local; bounded push-enabled criteria live only in the private service-role-only subscription row and are replaced, cleared, or deleted with its lifecycle; delivery rows and logs contain no rule content. |
| Oversized subscribe input consumes work or retries forever | Reject more than 32 KiB before JSON parsing with a stable non-retryable client outcome and no database access. |
| Oversized Web Push payload retries forever or deletes a valid endpoint | Enforce 3,500 UTF-8 bytes before enqueue/send; provider `413` is permanent for the delivery but does not delete the subscription. |
| Free-tier work grows excessively | Five-rule and 8 KiB caps, one active-subscription query, transition-only matching, no N+1 calls, and a synthetic workload check. |
| A polling refresh moves an active user back to page one | Direct activation resets; same-owner snapshot updates preserve and clamp the page through the frozen foundation API. |
| Two feature views conflict | One namespaced shared-view owner, an immediate exact owner callback, and explicit ownership-change UI. |
| Rule editing is inaccessible | Native semantics, labeled validation, predictable focus return, and phone/keyboard checks. |

## Walking skeleton

The first production-shaped slice uses one rule with one keyword and one selected exact heat:

1. Validate, persist, and activate it locally.
2. Filter the current validated snapshot through the shared view API.
3. Synchronize its push projection through the existing installation credentials.
4. Store it in private `push_subscriptions.radar_rules`.
5. Match a future increasing heat observation.
6. Enqueue one existing durable outbox row and deliver the current notification shape with only bounded generic Radar source/count metadata.
7. Replay the same snapshot without creating a duplicate.

The five-rule editor and remaining criteria follow only after this path passes.

## Executable work packages

### DR-01 — Freeze the V1 schema and parity fixtures

- **Outcome:** Both runtimes validate, normalize, parse, and match the same bounded rule meaning.
- **Why now:** Every later package depends on stable semantics, especially strict price and exact heat.
- **Scope:** Add fixtures for every valid criterion, AND/OR behavior, casing/whitespace/Unicode, every ambiguous price, bounds, unknown fields, heat ordering, first observation, rule creation after heat state exists, and later transition outcomes.
- **Non-goals:** DOM, Push subscription mutation, database writes, or delivery.
- **Inputs and dependencies:** Approved price and push semantics and the current published deal contract.
- **Interfaces:** Local envelope, remote envelope, `matchesView`, `matchesNotification`, normalization, and simple-price results.
- **Implementation notes:** Prefer one cross-runtime pure module only if its Deno/browser loading is proven without a dependency; otherwise keep thin adapters bound by the same fixtures.
- **Acceptance criteria:** Validation is exact and idempotent, every ambiguous price is unknown, first-observation and non-retroactive-enablement semantics are explicit, and browser/server results agree for the complete corpus.
- **Verification:** Direct rule-contract, price, transition, and parity tests plus a representative-snapshot coverage report.
- **Handoff:** Frozen contract, fixtures, and a recorded internal gate decision to DR-02, DR-03, and DR-04; stop for user direction if either runtime contradicts an approved semantic decision.

### DR-02 — Deliver local saved views

- **Outcome:** Users can manage five rules and activate one persistent current-snapshot view without enabling push.
- **Why now:** It provides independent value and validates the model before notification coupling.
- **Scope:** Add the feature module, its CSS, local storage, dialog/editor, match counts, active-view behavior, ownership handling, and focused tests.
- **Non-goals:** Notification permission, API calls, migration, or server delivery.
- **Inputs and dependencies:** DR-01 and the reviewed foundation commit.
- **Interfaces:** `subscribeSnapshots`, `getCurrentSnapshot`, shared view-owner methods, and `deal-radar-v1`.
- **Implementation notes:** Create all UI through feature-owned DOM, use `textContent` for user terms, reset to page one only for direct activation, and use the same-owner non-resetting API call when recomputing after each accepted snapshot.
- **Acceptance criteria:** Create, edit, delete, cap, persistence, corruption, active deletion, ownership replacement, zero-result, clear, keyboard, and small-screen behavior match this plan.
- **Verification:** Pure storage/matcher tests, DOM harness, full frontend suite, build, and local built-app checks.
- **Handoff:** Local feature and notification adapter expectations to DR-03 and DR-05.

### DR-03 — Persist targeted preferences through the existing installation

- **Outcome:** Push-enabled rule projections are atomically stored with the existing anonymous device subscription.
- **Why now:** Reusing the current credential and concurrency path avoids a second notification lifecycle.
- **Scope:** Add one migration, pre-parse 32 KiB request-envelope enforcement, Edge validation/update behavior, a narrow `window.DealNotifications` Radar adapter, and extensions to installation/intent/reconciliation state and tests.
- **Non-goals:** Deal-transition matching or another subscription table.
- **Inputs and dependencies:** DR-01 and existing notification authentication and lifecycle behavior.
- **Interfaces:** Optional `radarRules`, explicit empty clear, legacy omission preserve, and feature-to-notification adapter methods.
- **Implementation notes:** A subscription remains valid with at least one broad threshold or one remote Radar rule, only explicit user action can trigger permission enrollment, local names are stripped before remote validation, desired intent is persisted before mutation, and `413 request_too_large` is not automatically retried.
- **Acceptance criteria:** Threshold-only clients remain unchanged; targeted-only and mixed preferences work; local-only rules and all names never leave the browser; desired/acknowledged divergence is never reported as synced; failed edit/delete/clear warns that old criteria may remain active and later reconciles; invalid or oversized envelopes fail without authentication/partial writes/retry loops; and all stale/multi-tab/timeout/disable guarantees remain intact.
- **Verification:** Existing notification client suite plus targeted-only, mixed, clear, legacy omission, desired-versus-acknowledged startup, edit/delete/clear timeout, warning persistence, explicit retry, successful later reconciliation, 32 KiB boundaries, content-length mismatch, failure classification, stale endpoint, simultaneous-tab, and global-disable cases; validate migration constraints locally when available.
- **Handoff:** Backward-compatible storage and client adapter to DR-04 and DR-05.

### DR-04 — Match transitions and enqueue exactly once per observed heat

- **Outcome:** Future qualifying rule matches generate one durable targeted push per installation, deal, and observed heat level.
- **Why now:** This is the server-side user outcome and highest regression risk.
- **Scope:** Extend the active subscription projection, transition matching, reason aggregation, privacy-safe durable payload metadata, 3,500-byte enforcement/fallbacks, provider-413 classification, and focused logic tests.
- **Non-goals:** UI, new transport, per-rule database queries, or a new queue.
- **Inputs and dependencies:** DR-01 and DR-03.
- **Interfaces:** Active rows include `radar_rules`; payload `source` is `threshold`, `radar`, or `both`; `matched_rule_count` is bounded; existing delivery uniqueness remains authoritative.
- **Implementation notes:** Evaluate all rules in memory after the existing single subscription load, aggregate only a reason/count, measure serialized UTF-8 bytes before enqueue/send, and keep stale-endpoint deletion separate from permanent payload failure.
- **Acceptance criteria:** First-observed and later exact selected heat alerts occur once, skipped unobserved heat does not synthesize, nonmatching and unknown numeric fields stay silent, several reasons dedupe without durable rule content, broad-only behavior is unchanged, replay remains idempotent, retry retains the original bounded payload, and provider `413` does not retry or delete the subscription.
- **Verification:** Full transition matrix, parity fixtures, payload privacy/byte/fallback boundaries, dedupe, replay, partial enqueue, retry, provider 413, endpoint 404/410, aggregate-error drain, and bounded synthetic-work tests.
- **Handoff:** Tested delivery behavior and sanitized aggregate counters to DR-05.

### DR-05 — Verify the complete local and push journey

- **Outcome:** The built static app, migration, notification function, and outbox satisfy the walking skeleton and full editor journey without broad-alert regression.
- **Why now:** Separately correct packages do not prove lifecycle integration.
- **Scope:** Combine all Radar packages on the reviewed foundation, run full verification, inspect privacy and final diff, and prepare rollout/rollback evidence.
- **Non-goals:** Production migration, deployment, centralized analytics, or unrelated cleanup.
- **Inputs and dependencies:** Passing DR-02, DR-03, DR-04, and the integration owner's current merged baseline.
- **Interfaces:** All frozen contracts above and no shared-file edits outside integration-owner control.
- **Implementation notes:** Use controlled local/synthetic subscriptions and snapshots rather than production mutation.
- **Acceptance criteria:** Local-only, targeted-only, mixed broad/targeted, unsupported browser, invalid storage, API failure with visible remote divergence, later reconciliation, disable, re-enable, and exact transition journeys all pass.
- **Verification:** Focused tests, complete `npm --prefix site test`, `npm --prefix site run build`, Python regression suite, local Supabase reset/function checks when available, controlled outbox inspection, phone/desktop/keyboard review, `git diff --check`, and final status/diff review.
- **Handoff:** Release-readiness input with exact checks, unrun external checks, migration order, rollback, and known limitations.

## Exclusive file ownership

This goal owns:

- `site/public/features/deal-radar.js`
- `site/public/features/deal-radar.css`
- `site/tests/deal-radar.test.js`
- Radar-specific fixtures and pure helper modules
- `site/public/notifications.js`
- `site/tests/notifications-client.test.js`
- `supabase/functions/notifications/index.ts`
- `supabase/functions/notifications/logic.mjs`
- notification-specific tests changed for Radar
- one new additive Radar migration

This goal must not edit:

- scraper or deal-data publication logic
- Momentum or Since Away modules, tests, storage, or CSS
- `site/public/app.js`, `site/src/index.html`, `site/src/input.css`, `site/scripts/copy-assets.js`, or `site/package.json`
- `README.md`, which is consolidated by the integration owner from feature handoff notes
- generated `site/dist` files

If an unavoidable foundation change is discovered, the feature agent records an integration request and continues with feature-local work rather than taking shared ownership.

## Acceptance criteria

1. The local and remote V1 schemas are exact, bounded to five rules and 8 KiB, reject unknown or malformed data, and strip local names from the remote projection.
2. Browser and Edge matchers pass one binding fixture corpus.
3. The simple-price parser accepts only approved unambiguous values and rejects every ambiguous offer fixture.
4. Users can create, edit, delete, persist, activate, and clear up to five rules.
5. A local-only rule never requests permission or leaves the browser.
6. Existing controls further refine an active Radar view; direct activation resets to page one; silent same-owner snapshot refresh preserves a valid page; and clearing restores the normal list.
7. Targeted-only, broad-only, and mixed preferences synchronize through the current anonymous installation.
8. Legacy clients preserve remote Radar preferences when omitting the new field.
9. Global Disable stops all push but preserves local rules.
10. A rule active before a matching deal's first global observation enqueues one delivery at a selected heat, and a rule enabled after that heat is recorded does not alert retroactively.
11. A later matching selected higher-heat observation enqueues one durable delivery, while repeated same-heat, nonmatching, ambiguous-numeric, skipped-unobserved-heat, and duplicate-reason alerts do not occur.
12. The subscribe body is rejected above 32 KiB before JSON parsing or database access and the browser does not retry that intent automatically.
13. Every new push payload is at most 3,500 UTF-8 bytes; a provider `413` permanently fails only that delivery without retrying or deleting the subscription; endpoint `404`/`410` behavior is unchanged.
14. Existing replay, durable retry, stale endpoint, timeout, multi-tab ordering, and permanent cleanup behavior remains intact.
15. Rule names, IDs, and criteria remain private to their approved lifecycle and never appear in delivery payloads, logs, or aggregate telemetry.
16. Matching introduces no N+1 database call or extra deal-data request.
17. Keyboard, focus, phone/desktop layout, validation, zero-result, unsupported-push, API-error, and disabled states pass.
18. Focused and full frontend, notification, Python regression, build, migration, and final diff checks pass or unavailable external checks are reported exactly.
19. A failed or timed-out push-affecting create/edit/delete/clear preserves the local desired rule, exposes desired-versus-acknowledged divergence with the approved warning, never claims success, and reconciles later through the existing single-writer intent path.

## Verification matrix

- Pure contract: bounds, normalization, Unicode, terms, exact stores, exclusions, discount, heat order, and serialization size.
- Price parser: plain dollars, commas, decimals, leading/trailing space, from/starting-at, multi-buy, range, percentage, free, with-purchase, subscription, and malformed values.
- Local UI: CRUD, five-rule limit, invalid input, persistence, corrupt storage, active deletion, view ownership, zero matches, and clear.
- Notification client: targeted-only enrollment, mixed save, clear, old-client omission, permission denial, desired/acknowledged divergence, failed edit/delete/clear warning, startup/explicit retry reconciliation, 32 KiB boundaries, non-retrying 413, timeout, stale endpoint, two tabs, global disable, and local-rule survival.
- Server logic: first observation, post-state rule enablement, later exact heat transition, skip behavior, several rule matches, broad plus Radar, replay, retry payload stability, 3,500-byte normal/fallback boundaries, provider 413, endpoint 404/410, partial enqueue, and error drain.
- Security/privacy: RLS and grants unchanged, invalid credentials fail, pre-parse request limits apply, names are stripped remotely, durable payloads contain no rule IDs or criteria, lifecycle removal works, and logs contain no rule content.
- User journey: create local rule, activate, refine with existing filters, enable exact heat push, process synthetic transition, inspect durable row, disable, and retain local view.
- Visual/accessibility: phone, desktop, high zoom, keyboard-only, focus return, native dialog behavior, disabled and error states.
- Cost: one active-subscription load, in-memory bounded matching, no per-rule query, only bounded existing subscribe/dispatch interactions, no extra deal-data/source request, and no new provider.

## Rollout and rollback

Rollout order after separate authorization:

1. Apply the additive private migration.
2. Deploy the backward-compatible notification function while the Radar UI is absent.
3. Exercise a threshold-only installation and a controlled targeted-only installation.
4. Deploy the static Radar feature.
5. Observe at least one full scrape cadence and inspect publication independence, broad-alert behavior, Radar delivery counts, and errors.
6. Expand beyond controlled devices only after the integrated gate passes.

Rollback:

1. With separate operational authorization, pause the external ten-minute dispatcher and wait for the active scrape and notification request to finish.
2. Query the durable outbox and require zero `processing` rows before continuing; if any remain, stop and request operational direction rather than deleting or overriding a lease.
3. Deploy a reviewed notification-function version that accepts the additive column but creates no new Radar matches, while retaining broad-alert processing and the request/payload safety gates.
4. In a separately authorized database transaction, enumerate and record the exact count and IDs of only `pending` or `failed_transient` rows whose payload has `source = "radar"`; delete exactly that reviewed set and fail the transaction if the affected count differs.
5. Retain every `source = "both"` row because it independently represents an existing broad alert, and retain accepted, delivered, failed-permanent, and legacy rows as audit history.
6. Verify zero claimable Radar-only rows, zero processing rows, unchanged broad/both target counts, and no new Radar enqueue in a controlled process fixture.
7. Remove the static Radar entry in a normal source rollback, then resume the dispatcher only after those checks pass.

Deleting the exact claimable Radar-only set is a material destructive action and requires target inspection and authorization at action time.

Already accepted Web Push requests cannot be recalled.

The additive private column remains, and local saved rules remain in each browser.

Migration application, deployment, dispatcher control, and database cleanup remain separately authorized.

## Feedback and learning loop

No new analytics provider is required.

Private aggregate operational signals can count installations with nonempty Radar rules and deliveries whose sanitized source is Radar, threshold, or both.

Rule names and terms must never be logged or copied into aggregate telemetry.

Dogfooding should test whether users can create, activate, understand, and clear a rule without assistance and should record concrete false-positive and false-negative examples.

Push status `accepted` means the push service accepted the request and does not prove device display or click.

Saved-view usage and click-through remain unknown in the MVP.

If those signals become decision-critical, they require a separate privacy and instrumentation plan.

## Approved product decisions

The user approved all nine decisions exactly as proposed:

1. Use exact `notifyAt` heat levels rather than a minimum-threshold-once model.
2. Use strict simple-price matching for the maximum-price criterion.
3. Use OR within lists and AND across filled groups.
4. Use exact normalized store matching rather than substring matching.
5. Allow one active Radar view with current controls further refining it.
6. Use a separate Radar manager while retaining broad Alerts.
7. Do not generate retroactive push notifications.
8. Send one combined notification when broad and Radar reasons match the same observed heat.
9. Keep centralized click analytics out of the MVP.

## Copy/paste Goal Mode objective

```text
Implement the approved My Deal Radar vertical slice in deals-velocity-site from the reviewed parallel-feature foundation commit.

Use the exact local and remote V1 contracts, matching rules, price semantics, notification heat semantics, lifecycle behavior, and DR-01 fixture gate in plans/task-my-deal-radar.md as the source of truth.

Deliver at most five accountless per-device saved rules, one active current-snapshot view, and optional targeted Web Push through the existing private anonymous installation and durable outbox.

Keep local-only rules entirely in the browser and synchronize only rules with selected notification heat levels.

Keep rule names local, never place rule names/IDs/criteria in durable delivery payloads or logs, enforce the 32 KiB pre-parse subscribe-body gate and 3,500-byte Web Push payload gate, and treat provider 413 as permanent for only that delivery without deleting the subscription.

Preserve first-observation notification behavior, make post-observation rule enablement non-retroactive, reset pagination only for direct Radar activation, and preserve/clamp it during same-owner snapshot refreshes.

Preserve broad heat alerts and every current timeout, stale-endpoint, reconciliation, multi-tab ordering, retry, replay, global-disable, and permanent-failure guarantee.

Treat local rules as desired state and the adapter envelope as last acknowledged remote state; if a push-affecting save/delete/clear fails, keep the local view usable, persist the desired intent, visibly warn that previous alert settings may still be active, never claim sync, and reconcile later through the existing single-writer path without prompting.

Own only Radar feature files, Radar tests and fixtures, site/public/notifications.js, notification Edge Function files/tests, and one additive private migration.

Do not edit shared foundation files, scraper/deal-data code, another feature's files, generated dist files, commit history, deployment state, or production data.

Add no account, new provider, external API, extra scrape, extra deal-data request, production dependency, paid service, public rule table, or rule-content logging.

Continue until every acceptance criterion and verification gate passes, the built local and controlled push journeys are exercised, the exact final diff is reviewed, and a migration-first rollout plus bounded authorized rollback handoff is produced.

Do not apply a production migration, deploy, commit, or push without separate authorization.

If the approved price or push semantics cannot be implemented exactly, client/server parity fails, or an existing notification race test regresses, stop and report the evidence rather than weakening the contract.
```
