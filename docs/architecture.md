# Architecture

## Purpose and scope

Deals Velocity observes the Slickdeals frontpage, derives bounded activity metrics, publishes immutable snapshots, and presents them through a static browser application.
It has no user accounts, does not claim complete deal history, and does not treat disappearance from the frontpage as expiration.
Operational configuration and deployment procedures live in [Operations](operations.md).

## Components and boundaries

| Component | Responsibility | Boundary | Canonical implementation |
|---|---|---|---|
| Frontpage parser | Fetch one frontpage and normalize deal cards. | Third-party HTML to typed deal observations. | `scraper/scraper.py` |
| Metric engine | Calculate discounts, recent and lifetime velocity, heat labels, and Momentum history. | Compact observations to enriched deals. | `scraper/velocity.py`, `scraper/momentum.py` |
| Scrape orchestrator | Retrieve state, run the parser, publish the next version, and request notification processing. | Environment-authenticated HTTP. | `scripts/run_scrape.py` |
| Deal-data Edge Function | Validate, store, recover, atomically register, and retain publications. | `GET /state` and `POST /publish`. | `supabase/functions/deal-data/` |
| Publication storage | Expose the latest pointer and immutable snapshots while keeping compact state private. | Public metadata and snapshot reads; service-role writes. | `supabase/migrations/202607180001_deal_data_publications.sql` |
| Notification Edge Function | Manage anonymous installations and process durable broad or targeted Web Push deliveries. | `POST /subscribe`, `/disable`, and `/process`. | `supabase/functions/notifications/` |
| Static application | Validate published data, render and filter deal cards, and coordinate optional features. | Browser-safe static configuration and public reads. | `site/public/app.js`, `site/src/` |
| Browser features | Add Momentum, Keep Tabs, and Since You Were Away without changing the core renderer. | Frozen `window.DealsVelocityApp` API. | `site/public/features/` |

## Data and control flow

1. An operator-managed scheduler dispatches the manual-only GitHub Actions workflow at the intended cadence.
2. The scraper authenticates to `GET /state`, which returns the latest publication version plus the newest valid retained compact state.
3. The parser makes one Slickdeals frontpage request and returns normalized deals without per-deal page requests.
4. The metric engine appends a compact vote observation, bounds state to 48 observations, and enriches the public snapshot.
5. The scraper sends `parent_version`, `snapshot`, and `state` to `POST /publish` using the separate publisher secret.
6. The Edge Function validates the complete request, writes content-addressed objects, and registers metadata with compare-and-swap lineage protection.
7. Registration makes the public metadata row the publication pointer only after both the public snapshot and private state object are durable.
8. Retention removes old publication objects in bounded background batches after publication has succeeded.
9. The browser polls the publication pointer every 60 seconds and fetches the immutable snapshot only when the version changes.
10. The core validates the pointer and snapshot together, commits core state, renders, and then emits an isolated frozen descriptor to feature subscribers.
11. After durable publication, the scraper optionally sends the same public snapshot to notification processing; failure is logged but does not invalidate publication.

An empty scrape never replaces the current publication.
The frontpage parser emits one observation per thread ID, preserving source order and the first card's complete record when the source repeats a deal.
It accepts both legacy `dealCard` and current `dealCardGridV2` markup through the same normalization and validation rules.
Visible card text preserves existing word boundaries across inline markup and explicit line breaks, while date parsing falls back from an invalid tooltip to a valid visible age, including day-relative labels.
Malformed or out-of-range dates use the existing fallback.
Leading Free qualification text and percentage offers without a preceding currency amount do not supply a price for calculated discounts.
Standalone `Save $amount`, `$amount off`, and `Buy N Get M Free` labels also omit the calculated discount and retain their visible offer text, including compact inline variants.
Nonfinite source prices or discount calculations omit the calculated discount rather than blocking publication.
Cards with IDs longer than 128 Unicode code points or unconvertible or unsafe vote counts are skipped, while invalid comments or views use the existing zero default.
Vote differences outside the safe-integer range publish as `null`.
Compact-state and publication validators still reject duplicate IDs that reach those boundaries.
If the newest private state is missing or corrupt, the deal-data function searches retained publications for the newest valid state and returns it with the current parent version so the next successful publish repairs lineage.

## Publication and storage contracts

The public snapshot contains `scraped_at`, `count`, and at most 1,000 enriched deals.
The compact state uses schema version 1 and contains at most 48 strictly chronological vote observations.
Publication versions are lowercase SHA-256 values, immutable snapshots use `v1/YYYY/MM/DD/<snapshot-sha>.json`, and private compressed state uses `v1/YYYY/MM/DD/<state-sha>.json.gz`.
The public `deal_data_publications` table is the small readable index, the `deal-snapshots` bucket is public, and the compressed `deal-state` bucket is private.
The Edge Function accepts at most 2 MiB for either decoded snapshot or state and at most 3 MiB for the combined request.
The request limit counts bytes while streaming, independently of the declared Content-Length, and cancels an oversized upload before storage or registration.
Recovery and immutable-state verification also enforce 2 MiB on stored compressed objects and stop decompression when decoded output exceeds 2 MiB.
Retention keeps the newest 48 publications and deletes at most three expired publications per background pass.
Failed publication requests retain immutable uploads because a lost response or concurrent request may already have registered them.
Unregistered objects can be reused by a retry and otherwise require separate, coordinated reconciliation.
The producer, Edge validator, and browser independently validate their boundary instead of trusting another runtime.
The Python producer bounds service responses to 3 MiB, including the private state's publication context, and preserves retained surrogate IDs with JSON escapes while leaving normal Unicode as UTF-8.
UTC timestamps must represent real calendar dates in years 0001 through 9999; JavaScript date normalization must not admit a state that Python cannot read.
JavaScript publication identity and ordering retain all supported fractional digits rather than rounding to milliseconds, and a different version at the same instant cannot replace the browser's current snapshot.
Python state ordering, prior-observation selection, and Momentum bucket boundaries retain admitted nanosecond clock precision without rewriting stored timestamps.
Velocity rates keep the one-minute elapsed-time floor and existing rounding, while producer timestamp generation keeps its native microsecond precision.
Deal links must be absolute HTTP(S) URLs without embedded control characters or spaces.
The parser resolves relative links, preserves admitted Unicode URL text, and uses the frontpage fallback for source links it detects as unsafe or malformed.
Hostname admission uses standard-library IDNA checks with targeted browser-compatibility guards; Unicode-version differences and valid RTL labels rejected by that codec remain compatibility limits.

## Browser core and feature seam

The core renders 25 deals per page and preserves the server-computed order when sorting by velocity.
It validates no more than 1,000 deals, caps publication and snapshot responses at 2 MiB of decoded UTF-8 data, uses a 15-second published-data timeout, and rejects stale or mismatched pointer/snapshot pairs.
Streaming reads stop at the byte limit and failed HTTP responses cancel unused bodies.
When TextDecoder is unavailable, bounded streamed bytes use native Response decoding; older browsers without either streaming decoding path check the limit after reading text.
Successful polls reapply the posted-time window even when the publication is unchanged.
Failed background polls keep the current cards and show that the last count is retained while retrying; a successful unchanged poll also clears this status.
When snapshot acquisition or validation fails, the next scheduled retry for that URL reloads its HTTP cache entry until validation succeeds; other immutable snapshots retain normal cache reuse.
Refresh failure and recovery announce once through a polite status region; countdown ticks and repeated failures remain silent.
Rendering preserves keyboard focus on the same ticket when present, or moves it to the results summary when that ticket leaves the visible page.
HTML escaping preserves carriage returns, and direct DOM assignment restores any accepted thread IDs changed by HTML parsing so focus and feature lookups retain exact snapshot identity.
Blank deal and catch-up mover titles display the existing "Untitled deal" fallback so their links retain an accessible name.
Missing or failed images preserve the card's photo stage without showing a broken-image icon.
Discount badges use whole percentages and omit positive values that round to zero.
When native dialog methods are unavailable, settings dialogs contain focus, block background actions, and restore the prior background accessibility attributes when closed.

`window.DealsVelocityApp` is frozen and exposes only these methods:

| Method | Contract |
|---|---|
| `subscribeSnapshots(listener)` | Immediately delivers the current descriptor when present, then each newer committed version, and returns an idempotent unsubscribe function. |
| `getCurrentSnapshot()` | Returns the shared frozen descriptor or `null`. |
| `setVisibleThreadIds(ownerId, ids, options?)` | Gives one feature ownership of an external ID filter and composes it with core search, time, sorting, and pagination. |
| `clearVisibleThreadIds(ownerId)` | Clears the external filter only when called by its active owner. |
| `subscribeViewOwner(listener)` | Immediately reports the current owner and reports later ownership changes. |

Each descriptor contains the publication `version`, `scrapedAt`, a defensive deeply frozen clone of the validated deal array with personalized heat labels, and a frozen six-number `heatThresholds` array in ascending tier order, expressed in votes/hour.
Saving heat settings emits a replacement descriptor for the same publication version; unchanged publication polls still emit nothing.
Listener failures are isolated from core rendering and other listeners.
An owner ID must match `^[a-z][a-z0-9-]{0,39}$`.
An external view accepts at most 1,000 unique nonempty thread IDs of at most 128 Unicode code points.
Activating a new owner resets pagination, while a same-owner background refresh may preserve or clamp the page through `resetPage: false`.
An identical same-owner ID set is a no-op.

## Feature loading

The build copies the complete `site/public/features/` subtree and generates a sorted manifest from direct production `.js` entries.
Test files, source maps, nested JavaScript files, duplicate entries, and invalid paths are not production entries.
The classic-script loader loads entries sequentially in deterministic order and continues after an individual failure.
A stalled entry is moved to a separate document after 15 seconds before later entries load, preventing it from executing late.
Browsers that cannot safely move the script retain normal load/error progression.
Each feature loads only its own stylesheet and must remain harmless when its required API or browser capability is unavailable.
Momentum and Since You Were Away add no data request after their bounded same-origin assets load, while Keep Tabs uses only the existing notification endpoint when push synchronization is requested.

## Durable feature contracts

### Velocity settings

Recent velocity is the change in votes divided by elapsed hours since the previous actual observation, with a one-minute elapsed-time floor and two-decimal rounding.
Heat uses that rate, falls back to lifetime velocity only when recent velocity is absent, and remains unknown without either rate.
The default minimum rates for Warming, Hot, Surging, Blazing, On Fire, and Inferno are 12, 18, 24, 30, 36, and 42 votes/hour, equivalent to 2, 3, 4, 5, 6, and 7 votes per ten minutes.
Settings displays votes per ten minutes and converts decimal inputs to hourly values without raising exact boundaries through multiplication rounding.
One schema-version-1 envelope under `deal-velocity-thresholds-v1` stores six strictly increasing, positive, finite hourly thresholds no greater than JavaScript's safe integer limit.
Malformed or unavailable preferences use defaults without stopping deal loading; failed saves leave the current settings intact.
Saving or receiving a cross-tab storage update reclassifies existing deals without changing numeric rates, publication identity, or server order.
The frozen `window.DealsVelocityThresholds` adapter exposes `get()` and isolated, immediate `subscribe(listener)` updates for notification synchronization.
Settings remains available without Web Push support, and preferences are local to this browser rather than shared across devices.
The upper-right gear opens the velocity panel, while Deal Bell opens the notification panel within the shared dialog shell; hidden panels are excluded from keyboard navigation and closing restores focus to the corresponding opener.
The velocity panel retains notification synchronization feedback when saved thresholds have not yet reached the installation.

### Momentum Story

The producer constructs exactly sixteen cumulative vote slots covering fixed half-hour buckets across eight hours.
Missing observations remain `null`, are never carried forward, and break the rendered trend instead of being bridged.
The final slot must exist and equal the deal's current vote count.
The browser derives adjacent interval gains and losses, then applies one shared snapshot-wide percentile-capped scale with a five-tally positive floor.
It draws monotone curves without overshoot, omits charts without an adjacent interval, and exposes a generated accessible SVG title.
Interval titles use exact large-integer differences when supported and identify approximate differences in older browsers when the gain exceeds the safe-integer range.
Momentum reuses the accepted snapshot and adds no persistence, animation, hover contract, API, or network request.

### Keep Tabs

The public product name is Keep Tabs, while `deal-radar` file names, owner IDs, storage keys, and `radar_rules` database fields are compatibility contracts.
One browser stores a schema-version-1 envelope under `deal-radar-v1` with at most five rules and an 8 KiB serialized limit.
Rule names remain local, and only rules with selected notification heat levels are projected to the anonymous notification installation.
The remote projection strips the local name and minimum-view heat while retaining the content criteria and exact notification heat levels.
Each rule supports normalized title keywords, exact normalized stores, title-or-store exclusions, strict unambiguous simple price, minimum discount, and current-view heat criteria.
Each term list contains at most five unique terms, all three lists contain at most fifteen terms total, and names and terms are bounded to 40 Unicode code points.
The current view uses a minimum heat threshold, while notifications match only explicitly selected exact heat levels.
The first recorded valid heat counts as entering that heat, enabling a rule after an observation is not retroactive, and skipped intermediate heat levels are not synthesized.
Direct activation resets pagination and accepted snapshot refreshes preserve or clamp it.
Local-only rules never request notification permission or leave the browser.
An editor opened before the same rule changes in another tab retains its draft and reports a conflict instead of overwriting the newer rule.
Clearing local browser storage in another tab clears the saved rules and their active view.
An asynchronous deletion preserves a newer editor's focus and draft, while ordinary deletion moves focus to the next rule or new-rule control.
Keep Tabs stays hidden until opened and supports Escape and focus restoration when native dialog APIs are unavailable.
Targeted delivery payloads contain generic source and match-count metadata rather than rule names, IDs, or criteria.

### Since You Were Away

The feature stores one schema-version-1 compact baseline in IndexedDB database `deals-velocity-since-away-v1`, store `baselines`, key `current`.
The baseline contains at most 1,000 unique IDs, limits each ID to 128 Unicode code points, and is capped at 256 KiB.
New baselines also retain the six-number heat settings fingerprint; a mismatch, including a legacy baseline without that fingerprint, silently reseeds the baseline and clears any old briefing instead of comparing labels produced by different settings.
Baseline timestamps use the publication's valid UTC calendar range; invalid stored records are silently reseeded from the current snapshot.
First use seeds silently, visible polling advances the acknowledgement without a briefing, and hidden polling does not acknowledge unseen data.
Leaving visibility refreshes the last displayed snapshot at the captured departure time, including unchanged publications.
On visibility return, a newer snapshot is compared once with the last visibly acknowledged baseline in one read/write transaction.
When background polling was suspended, the next accepted snapshot also qualifies if its publication time is no later than the browser's recorded return time.
A baseline more than 72 hours old is silently reseeded, while a baseline exactly 72 hours old remains eligible.
The briefing reports new, heated-up, cooled, and left-frontpage counts plus at most three positive vote movers.
New, heated, and cooled categories may own the shared grid view, while left-frontpage remains count-only because those deals are absent.
Missing, blocked, corrupt, or over-quota IndexedDB disables only this feature, and there is intentionally no `localStorage` fallback.
Briefing updates preserve focus on surviving controls; clearing its view moves focus to the heading, and dismissing it moves focus to the results summary.

### Notifications

Notification installations are anonymous per-device records with a private management secret stored in the browser.
Each installation may store private `velocity_thresholds`; `null` uses current defaults, and an omitted `velocityThresholds` enrollment field preserves existing preferences for older clients.
The one shared additive migration adds these fields for every installation; individual Settings saves are ordinary data updates and never run a migration.
The browser synchronizes saved values under the existing notification lock, retains the exact acknowledged request values, and reports pending changes while offline or after a failure.
Changing thresholds never enrolls a disabled installation or requests permission by itself.
Heat history retains the prior effective numeric rate and a metrics-presence flag, so the worker classifies both observations using each recipient's current thresholds before matching broad or Keep Tabs selections.
Crossings within an unchanged published heat label can notify, while settings changes alone and cooling do not.
Legacy history without numeric rates seeds the next custom comparison silently, and the outbox still permits at most one delivery per installation, deal, and tier.
Cached and returned installation credentials must be nonempty strings; malformed cached credentials remain untouched and await explicit enrollment recovery.
Disable cleanup skips persisted entries without a usable nonempty string credential pair and retains valid failed remote requests for retry.
Failures from an available local unsubscribe remain pending as well; when Web Push APIs or a local subscription are unavailable, successful remote cleanup can complete independently.
When the exposed subscription key differs from the configured VAPID public key, the client rotates the subscription under its existing lock and preserves installation credentials and preferences.
Notification service requests have bounded deadlines for both fetch and response-body reading, including browsers without AbortController.
Responses are limited to 32 KiB of decoded UTF-8 data, and captured readers or late response bodies are canceled without delaying timeout or overflow errors.
Older browsers without a streaming decoding path check the size after reading text; without AbortController, a request waiting for headers can only cancel its body once those headers arrive.
The Deal Bell settings dialog closes through its close control, backdrop, or Escape and restores focus even when native dialog methods are unavailable.
When Web Push APIs are unavailable, enrollment and heat controls are disabled with an explanatory status, while saved installations retain remote cleanup access.
Heat-state reads are paginated, and stale or equal per-deal observations leave recorded heat unchanged while previously queued deliveries continue draining.
Quoted list literals preserve supported deal IDs, while scalar pagination cursors retain their raw value.
New enrollment cannot replace an existing endpoint's installation credentials; a browser that lost its credentials must rotate its local push endpoint before enrolling again.
Push transport accepts HTTPS endpoints only from the supported Google, Mozilla, Apple, and Windows provider hosts, with bounded, structurally valid encryption keys.
Enrollment also validates the public encryption key as a P-256 curve point before database access.
Malformed cached installation IDs follow the existing stale-installation recovery and idempotent-disable behavior rather than failing with a database error.
An optional subscription expiration is null or a nonnegative safe integer in epoch milliseconds, validated before database access.
The frozen `window.DealNotifications` adapter exposes only sanitized public state, state subscription, and Keep Tabs rule saving, never raw installation credentials or provider errors.
The notification function streams subscribe and disable bodies with a 32 KiB limit and accepts an 8 KiB remote Keep Tabs envelope.
Credential types and notification timestamps are validated before database access or queue writes, and malformed deal elements, object-valued consumed text fields, or nonpersistable heat strings reject the snapshot as a unit.
Snapshot processing authenticates before reading its body and allows 6 MiB because the Python dispatcher's ASCII escaping can triple a valid 2 MiB UTF-8 snapshot.
Recipient loading pages by stable subscription row ID and enqueues deliveries in batches of at most 500 before advancing heat state.
Web Push payloads are bounded to 3,500 UTF-8 bytes, use high urgency, and request a 24-hour TTL.
Payload fallback replaces oversized optional image metadata before dropping fitting deal text or its destination link.
Notification processing omits IDs that PostgreSQL cannot preserve losslessly, while publication and browser identities remain unchanged.
Notification payload strings replace null characters and unpaired surrogates with the Unicode replacement character, and diagnostic truncation preserves surrogate pairs so invalid text cannot block valid neighbors or queued retries.
The durable outbox distinguishes pending, processing, accepted, delivered legacy, transient failure, and permanent failure states.
Normal processing claims at most 100 rows, the database function caps a claim at 500, and a processing lease becomes reclaimable after 15 minutes.
Transient failures are scheduled five minutes later, endpoint `404` or `410` permanently fails delivery and removes the subscription only if its endpoint and encryption keys still match the claimed delivery, and provider `413` permanently fails only that delivery.
An accepted push-service response is not proof that the device displayed the notification.
Existing broad threshold alerts and targeted Keep Tabs alerts share the same installation and outbox without adding a per-rule query.
Turning off Deal Bell still unsubscribes locally when browser storage is full or blocked; remote cleanup credentials remain private in that window's memory until storage becomes writable or cleanup succeeds.
If a new enrollment cannot persist its management credentials, the browser retains cleanup intent and attempts both local unsubscribe and remote revocation instead of leaving an unmanaged active endpoint.
If storage and remote cleanup both remain unavailable, closing that window loses the in-memory cleanup retry.

## Trust and privacy boundaries

Slickdeals HTML is untrusted input and is normalized before enrichment.
Only the scraper and deal-data Edge Function receive `DEAL_DATA_PUBLISH_SECRET`.
Supabase administrative credentials remain inside Edge Functions and must never enter the static build.
The browser receives only the public publication URL, public snapshot base URL, browser-safe publishable key, notification function URL, and VAPID public key.
The public publication index and snapshots are readable by design, while compact state, subscriptions, rule projections, and delivery records remain private service-role data.
Keep Tabs names and local-only rules stay on-device, and Since You Were Away state stays in IndexedDB.
No feature adds analytics or an account system.

## Change coupling

- Change compact state limits or shape across the Python producer, deal-data validator, fixtures, and tests together.
- Change public deal fields across the scraper, Edge allowlist, browser normalizer, feature consumers, and compatibility tests together.
- Change Keep Tabs validation or matching across the feature, notification client, trusted Edge logic, database constraint, and parity fixture together.
- Change notification statuses or claims through a new migration plus Edge and migration-source tests.
- Change the browser feature API only with core, feature, performance, pagination, ownership, and failure-isolation tests.

Update this document when a component boundary, data flow, public interface, persistent schema, privacy boundary, feature semantic, or hard limit changes.
