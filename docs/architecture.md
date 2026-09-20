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
Compact-state and publication validators still reject duplicate IDs that reach those boundaries.
If the newest private state is missing or corrupt, the deal-data function searches retained publications for the newest valid state and returns it with the current parent version so the next successful publish repairs lineage.

## Publication and storage contracts

The public snapshot contains `scraped_at`, `count`, and at most 1,000 enriched deals.
The compact state uses schema version 1 and contains at most 48 strictly chronological vote observations.
Publication versions are lowercase SHA-256 values, immutable snapshots use `v1/YYYY/MM/DD/<snapshot-sha>.json`, and private compressed state uses `v1/YYYY/MM/DD/<state-sha>.json.gz`.
The public `deal_data_publications` table is the small readable index, the `deal-snapshots` bucket is public, and the compressed `deal-state` bucket is private.
The Edge Function accepts at most 2 MiB for either decoded snapshot or state and at most 3 MiB for the combined request.
Retention keeps the newest 48 publications and deletes at most three expired publications per background pass.
Failed publication requests retain immutable uploads because a lost response or concurrent request may already have registered them.
Unregistered objects can be reused by a retry and otherwise require separate, coordinated reconciliation.
The producer, Edge validator, and browser independently validate their boundary instead of trusting another runtime.
UTC timestamps must represent real calendar dates in years 0001 through 9999; JavaScript date normalization must not admit a state that Python cannot read.
Deal links must be absolute HTTP(S) URLs without embedded control characters or spaces.
The parser resolves valid relative links and falls back to the frontpage for unsafe or malformed source links, while preserving valid Unicode destinations.

## Browser core and feature seam

The core renders 25 deals per page and preserves the server-computed order when sorting by velocity.
It validates no more than 1,000 deals, uses a 15-second published-data timeout, and rejects stale or mismatched pointer/snapshot pairs.
Successful polls reapply the posted-time window even when the publication is unchanged.
Rendering preserves keyboard focus on the same ticket when present, or moves it to the results summary when that ticket leaves the visible page.

`window.DealsVelocityApp` is frozen and exposes only these methods:

| Method | Contract |
|---|---|
| `subscribeSnapshots(listener)` | Immediately delivers the current descriptor when present, then each newer committed version, and returns an idempotent unsubscribe function. |
| `getCurrentSnapshot()` | Returns the shared frozen descriptor or `null`. |
| `setVisibleThreadIds(ownerId, ids, options?)` | Gives one feature ownership of an external ID filter and composes it with core search, time, sorting, and pagination. |
| `clearVisibleThreadIds(ownerId)` | Clears the external filter only when called by its active owner. |
| `subscribeViewOwner(listener)` | Immediately reports the current owner and reports later ownership changes. |

Each descriptor contains the publication `version`, `scrapedAt`, and a defensive deeply frozen clone of the validated deal array.
Listener failures are isolated from core rendering and other listeners.
An owner ID must match `^[a-z][a-z0-9-]{0,39}$`.
An external view accepts at most 1,000 unique nonempty thread IDs of at most 128 Unicode code points.
Activating a new owner resets pagination, while a same-owner background refresh may preserve or clamp the page through `resetPage: false`.
An identical same-owner ID set is a no-op.

## Feature loading

The build copies the complete `site/public/features/` subtree and generates a sorted manifest from direct production `.js` entries.
Test files, source maps, nested JavaScript files, duplicate entries, and invalid paths are not production entries.
The classic-script loader loads entries sequentially in deterministic order and continues after an individual failure.
Each feature loads only its own stylesheet and must remain harmless when its required API or browser capability is unavailable.
Momentum and Since You Were Away add no data request after their bounded same-origin assets load, while Keep Tabs uses only the existing notification endpoint when push synchronization is requested.

## Durable feature contracts

### Momentum Story

The producer constructs exactly sixteen cumulative vote slots covering fixed half-hour buckets across eight hours.
Missing observations remain `null`, are never carried forward, and break the rendered trend instead of being bridged.
The final slot must exist and equal the deal's current vote count.
The browser derives adjacent interval gains and losses, then applies one shared snapshot-wide percentile-capped scale with a five-tally positive floor.
It draws monotone curves without overshoot, omits charts without an adjacent interval, and exposes a generated accessible SVG title.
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
Targeted delivery payloads contain generic source and match-count metadata rather than rule names, IDs, or criteria.

### Since You Were Away

The feature stores one schema-version-1 compact baseline in IndexedDB database `deals-velocity-since-away-v1`, store `baselines`, key `current`.
The baseline contains at most 1,000 unique IDs, limits each ID to 128 Unicode code points, and is capped at 256 KiB.
First use seeds silently, visible polling advances the acknowledgement without a briefing, and hidden polling does not acknowledge unseen data.
On visibility return, a newer snapshot is compared once with the last visibly acknowledged baseline in one read/write transaction.
When background polling was suspended, the next accepted snapshot also qualifies if its publication time is no later than the browser's recorded return time.
A baseline more than 72 hours old is silently reseeded, while a baseline exactly 72 hours old remains eligible.
The briefing reports new, heated-up, cooled, and left-frontpage counts plus at most three positive vote movers.
New, heated, and cooled categories may own the shared grid view, while left-frontpage remains count-only because those deals are absent.
Missing, blocked, corrupt, or over-quota IndexedDB disables only this feature, and there is intentionally no `localStorage` fallback.
Briefing updates preserve focus on surviving controls; clearing its view moves focus to the heading, and dismissing it moves focus to the results summary.

### Notifications

Notification installations are anonymous per-device records with a private management secret stored in the browser.
New enrollment cannot replace an existing endpoint's installation credentials; a browser that lost its credentials must rotate its local push endpoint before enrolling again.
Push transport accepts HTTPS endpoints only from the supported Google, Mozilla, Apple, and Windows provider hosts, with bounded, structurally valid encryption keys.
The frozen `window.DealNotifications` adapter exposes only sanitized public state, state subscription, and Keep Tabs rule saving, never raw installation credentials or provider errors.
The notification function streams subscribe and disable bodies with a 32 KiB limit and accepts an 8 KiB remote Keep Tabs envelope.
Snapshot processing authenticates before reading its body and allows 6 MiB because the Python dispatcher's ASCII escaping can triple a valid 2 MiB UTF-8 snapshot.
Recipient loading pages by stable subscription row ID and enqueues deliveries in batches of at most 500 before advancing heat state.
Web Push payloads are bounded to 3,500 UTF-8 bytes, use high urgency, and request a 24-hour TTL.
The durable outbox distinguishes pending, processing, accepted, delivered legacy, transient failure, and permanent failure states.
Normal processing claims at most 100 rows, the database function caps a claim at 500, and a processing lease becomes reclaimable after 15 minutes.
Transient failures are scheduled five minutes later, endpoint `404` or `410` permanently fails delivery and removes the subscription only if its endpoint and encryption keys still match the claimed delivery, and provider `413` permanently fails only that delivery.
An accepted push-service response is not proof that the device displayed the notification.
Existing broad threshold alerts and targeted Keep Tabs alerts share the same installation and outbox without adding a per-rule query.
Notification request deadlines include response-body reading.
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
