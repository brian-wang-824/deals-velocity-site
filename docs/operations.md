# Operations

## Scope and safety

This runbook covers local setup, verification, configuration, scheduled scraping, deployment, rollback, and recurring failure modes.
Architecture and data contracts live in [Architecture](architecture.md).
Scraping, workflow dispatch, database migration, secret changes, function deployment, Render deployment, notification processing, and production inspection mutate or contact external systems and require explicit authorization.
Use non-production Supabase and notification resources for controlled testing unless production mutation is intentionally in scope.

## Prerequisites and local setup

Use Python 3.12 or newer, Node.js 22.13 or newer with npm, and the Supabase CLI only for local or authorized Supabase work.
From the repository root in PowerShell:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-scraper.txt
npm --prefix site ci
```

Supabase CLI linkage and version metadata live under ignored `supabase/.temp/` and are local to each operator.
Run the CLI's normal project-link command when local Supabase work requires a linked project, and never commit the regenerated metadata.

## Configuration ownership

Never store real values in documentation, source files, logs, screenshots, or commits.

### GitHub Actions secrets

| Name | Purpose | Requirement |
|---|---|---|
| `SUPABASE_DEAL_DATA_FUNCTION_URL` | Base `deal-data` function URL; the scraper appends `/state` and `/publish`. | Required. |
| `DEAL_DATA_PUBLISH_SECRET` | Shared secret sent as `X-Deal-Data-Secret`. | Required and must match the Edge Function secret. |
| `SUPABASE_NOTIFICATION_PROCESS_URL` | Full notification processing URL ending in `/process`. | Optional with `SCRAPE_DISPATCH_SECRET`; omit both to skip notifications. |
| `SCRAPE_DISPATCH_SECRET` | Shared secret sent as `X-Scrape-Secret`. | Optional with the process URL; must match the notification Edge Function secret. |

The scrape workflow has read-only repository permission and does not commit generated snapshots.

### Supabase Edge Function secrets and platform values

| Name | Consumer | Purpose |
|---|---|---|
| `DEAL_DATA_PUBLISH_SECRET` | `deal-data` | Authenticates private state and publication routes. |
| `SCRAPE_DISPATCH_SECRET` | `notifications` | Authenticates snapshot processing. |
| `VAPID_PUBLIC_KEY` | `notifications` | Public Web Push key. |
| `VAPID_PRIVATE_KEY` | `notifications` | Private Web Push signing key. |
| `VAPID_SUBJECT` | `notifications` | Web Push contact subject. |
| `SITE_ORIGIN` | `notifications` | Allowed browser origin; configure explicitly in production. |
| `SUPABASE_URL` | Both functions | Platform project URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | Both functions | Platform administrative credential used directly by notifications and supported by deal-data. |
| `SUPABASE_SECRET_KEYS` | `deal-data` | Platform secret-key JSON fallback when a legacy service-role value is unavailable. |

Both functions have platform JWT verification disabled in `supabase/config.toml` because they implement route-specific authentication.
Do not expose publisher, dispatch, administrative, management, or VAPID private secrets to Render or browser code.

## Routes and authentication

| Route | Caller and authentication | Data classification |
|---|---|---|
| `GET <deal-data-base>/state` | Scraper with `X-Deal-Data-Secret`. | Private compact state and lineage. |
| `POST <deal-data-base>/publish` | Scraper with `X-Deal-Data-Secret`. | Private write containing public snapshot and private state. |
| `POST <notifications-base>/subscribe` | Browser with bounded anonymous installation credentials in the body. | Private subscription and optional projected rules. |
| `POST <notifications-base>/disable` | Browser with installation ID and management secret. | Private subscription removal. |
| `POST <notifications-base>/process` | Scraper with `X-Scrape-Secret`. | Private transition and delivery processing. |
| Public pointer and snapshot URLs | Browser with the browser-safe publishable key where required by the configured REST endpoint. | Public metadata and immutable snapshot. |

The notification function also answers CORS preflight requests.

### Render environment

| Name | Static output | Requirement |
|---|---|---|
| `SUPABASE_DATA_PUBLICATION_URL` | `DATA_CONFIG.publicationUrl` | Required in a Render build. |
| `SUPABASE_DATA_SNAPSHOT_BASE_URL` | `DATA_CONFIG.snapshotBaseUrl` | Required in a Render build. |
| `SUPABASE_PUBLISHABLE_KEY` | `DATA_CONFIG.publishableKey` | Required browser-safe key in a Render build. |
| `SUPABASE_NOTIFICATION_FUNCTION_URL` | `NOTIFICATION_CONFIG.edgeFunctionUrl` | Optional unless Web Push is offered. |
| `VAPID_PUBLIC_KEY` | `NOTIFICATION_CONFIG.vapidPublicKey` | Optional unless Web Push is offered. |

When `RENDER=true`, the asset-copy step validates all three data variables before replacing copied output in `site/dist/`.
The npm build runs Tailwind first, so CSS may already have been regenerated when that validation fails.
The current Render blueprint runs `cd site && npm install && npm run build`, publishes `site/dist`, and rewrites all routes to `/index.html`.

## Local verification

Run focused checks first, then the full relevant matrix:

```powershell
.\.venv\Scripts\python.exe -B -m unittest discover -v
npm --prefix site test
node --test supabase/functions/deal-data/logic.test.mjs
npm --prefix site run build
git diff --check
git status --short --branch
```

The Python suite mocks external HTTP boundaries and does not publish production data.
The frontend suite uses dependency-free Node harnesses and does not require live Supabase credentials.
The build writes ignored `site/dist/` and may report dependency-database freshness warnings without changing dependency versions.
No repository workflow currently runs this complete validation matrix automatically.

For browser-visible changes, serve `site/dist/` locally and exercise the affected journeys at phone, desktop, high zoom or reflow, keyboard-only, forced-colors, reduced-motion, and `?tv=1` states as relevant.
Inspect the console and network requests, including loading, empty, retry, unavailable-capability, and disabled states.

## Static build behavior

```powershell
npm --prefix site run build
```

Tailwind writes minified `site/dist/style.css`, then `site/scripts/copy-assets.js` removes stale output other than that CSS, copies required authored assets, copies the feature subtree, and generates browser-safe runtime configuration.
Local builds intentionally allow empty data configuration for offline layout and tests.
Do not edit generated `site/dist` files to fix a production build.

## Controlled scrape

Do not run a scrape until its target and authorization are clear.
For a configured non-production publisher, set process-scoped values without printing them, then run:

```powershell
$env:SUPABASE_DEAL_DATA_FUNCTION_URL = "https://PROJECT_REF.supabase.co/functions/v1/deal-data"
$env:DEAL_DATA_PUBLISH_SECRET = "use-a-secure-non-production-value"
.\.venv\Scripts\python.exe scripts/run_scrape.py
```

Set `SUPABASE_NOTIFICATION_PROCESS_URL` and `SCRAPE_DISPATCH_SECRET` only when the same controlled run should process notifications.
The scraper leaves the current publication untouched when the source yields no deals.
A publication failure stops notification processing, while a notification failure leaves the successful publication intact.

## Scheduler and workflow

`.github/workflows/scrape.yml` exposes only `workflow_dispatch`.
The intended ten-minute cadence therefore depends on an operator-managed external scheduler that is not configured or owned in this repository.
The workflow uses Python 3.12, a five-minute job timeout, one non-cancelling `scrape` concurrency group, and read-only repository contents permission.

Open question: record the external scheduler's owner, service, alert path, and pause/resume procedure in the authorized operations system rather than committing credentials here.

## Provisioning and deployment

Use this order for a new environment or a coordinated full-stack update:

1. Pause the external dispatcher and wait for any active scrape or notification-processing request to finish.
2. Apply all unapplied migrations in filename order with `supabase db push`.
3. Configure required Edge Function secrets through the Supabase secret mechanism.
4. Deploy the backward-compatible `notifications` function, then the backward-compatible `deal-data` function, both consistently with `supabase/config.toml`.
5. Configure GitHub Actions secrets and Render's browser-safe environment values.
6. Deploy the static site only after its required validators and backend consumers accept the current payloads.
7. Manually dispatch one scrape and verify the publication pointer, immutable snapshot, private state, frontend load, and optional notification processing.
8. Run a second scrape after another observation interval when comparison-based velocity or Momentum behavior must be verified.
9. Resume the external scheduler and observe at least one complete cadence.

For a narrower change, deploy consumers and validators before any producer or browser that depends on the new contract.
For configurable velocity tiers, apply `202611290001_velocity_thresholds.sql`, deploy the updated notification function, then deploy the browser and raised-default producer.
The numeric subscription preferences and retained prior velocity must exist before notification processing or settings synchronization uses them.
Existing label-only history seeds custom comparisons on the first numeric observation, and previously queued notifications keep their original payloads.
Migrations and Edge Functions should remain backward-compatible across the rollout window.
Do not deploy a frontend that emits or expects a contract the active Edge Functions cannot accept or serve.
When tightening URL or calendar validation, an existing malformed snapshot may no longer load in the updated browser.
During an authorized rollout, publish and verify a valid replacement using the corrected parser before releasing the stricter browser validator.
The deal-data state endpoint skips invalid calendar state and can recover from an older valid retained publication.

The command forms for an authorized Supabase deployment are:

```powershell
supabase db push
supabase secrets set DEAL_DATA_PUBLISH_SECRET="..."
supabase secrets set VAPID_PUBLIC_KEY="..." VAPID_PRIVATE_KEY="..." VAPID_SUBJECT="mailto:..." SCRAPE_DISPATCH_SECRET="..." SITE_ORIGIN="https://..."
supabase functions deploy notifications --no-verify-jwt
supabase functions deploy deal-data --no-verify-jwt
```

Supply real values only through the platform's secure secret mechanism.

## Operational verification

After a publication change, verify:

- `GET /state` returns either an empty response for a new environment or a valid parent version, recovered state version, and bounded compact state.
- `POST /publish` returns a lowercase SHA-256 version and a matching immutable snapshot path.
- The newest public metadata row points to an available public snapshot with matching timestamp and deal count.
- The private state exists and contains no more than 48 chronological observations.
- Two consecutive observations produce comparison-based metrics without changing the empty-start behavior.
- The browser makes one pointer request per poll and fetches a snapshot only for a newer accepted version.

When notifications are enabled, also verify:

- An existing broad threshold-only installation still works.
- A controlled targeted-only Keep Tabs installation stores only its projected rule data and produces expected matches.
- Delivery rows move through the durable states without duplicate same-transition alerts.
- Payloads remain generic and bounded, and endpoint-specific permanent failures do not delete unrelated installations.

## Rollback

Pause the dispatcher before rolling back a publication producer, validator, notification processor, or migration-dependent behavior.
Roll back static feature code through a normal source deployment; independently loaded feature assets can be removed without editing generated output.
Keep additive database columns and tables unless a separately reviewed destructive migration is necessary.
An Edge Function rollback must continue accepting the schema and clients that remain deployed.
Do not delete or override leased `processing` notification rows, and inspect exact row states before any separately authorized outbox cleanup.
Already accepted Web Push requests cannot be recalled.
Resume the scheduler only after a controlled publish, frontend read, and any affected notification path succeed.

### Feature-specific rollback constraints

- Momentum: stop emitting `momentum_story` before rolling the validator back; the static module can be removed independently, the additive validator may remain, and compact state needs no migration because it stays schema version 1.
- Since You Were Away: remove the static feature entry through a normal deployment; the inert shared API and bounded IndexedDB database may remain, and a later reintroduction must deliberately reuse or version its database contract.
- Keep Tabs: preserve the additive `radar_rules` column, first deploy notification code that stops new targeted matches while retaining broad alerts, pause processing, and require zero leased `processing` rows before any outbox cleanup.
- Keep Tabs cleanup: enumerate and separately approve the exact pending or transient-failure Radar-only rows, retain `source = "both"` rows and accepted, delivered, permanent-failure, and legacy audit rows, then remove the static feature only after targeted enqueueing is disabled.

## Troubleshooting

### The production build fails before copying assets

Check that the three required Render data variables are present and nonblank.
The asset-copy step preserves its prior output when production data configuration is incomplete, though Tailwind may already have regenerated `site/dist/style.css`.

### The browser shows no current data

Check the generated `data-config.js`, the public pointer response, the referenced snapshot path, matching timestamps and counts, CORS, and browser console errors without logging credentials.
The browser rejects malformed, stale, mismatched, oversized, or superseded data by design.

### The scrape publishes no update

An empty frontpage result intentionally leaves the current publication unchanged.
An empty scrape currently logs a warning and exits successfully, so a green workflow run does not prove that fresh data was published.
Check for `Published immutable snapshot` and `Scraped N deals` in the run log.
For an HTTP 200 response with zero deals, compare the returned card markup with the parser's legacy `dealCard` and current `dealCardGridV2` selectors before changing publication validation.
For other failures, distinguish source fetching, private state retrieval, payload validation, compare-and-swap conflict, storage, and publication registration before retrying.
The frontpage can repeat a deal card; the parser keeps the first card for each thread ID before building state or enriching the public snapshot.
If a run reports `Scrape returned duplicate thread_id`, verify it is running the parser with this normalization rather than relaxing the publication validator.
A source HTTP 403 is a separate access failure; duplicate-card normalization does not resolve it.

### State recovery reports an older version

The Edge Function recovered the newest valid retained state while preserving the current parent token.
Allow the next authorized successful publish to repair lineage, then verify the returned state and parent versions converge.

### Notifications are skipped or fail

Missing process configuration intentionally skips notification dispatch.
Notification transport or provider failure does not roll back published deal data, so inspect the durable delivery state and retry classification separately.
Keep the configured browser VAPID public key aligned with the notification function's signing key during key rotation.
Browsers exposing their subscription key automatically replace a mismatched subscription while preserving stored installation preferences.
Enrollment accepts HTTPS on port 443 for `fcm.googleapis.com`, `android.googleapis.com`, `updates.push.services.mozilla.com`, Apple `*.push.apple.com` hosts, and Windows `*.notify.windows.com` hosts.
Unsupported providers require an explicit source-level trust review before extending the allowed hosts; do not bypass validation to enroll an arbitrary URL.
Previously persisted invalid endpoints fail their delivery permanently without an outbound request.
An `endpoint_in_use` response preserves the existing owner; the browser recovers a lost-credentials installation by rotating its local subscription.
An expired delivery cannot delete an installation whose endpoint or encryption keys have since rotated.
If enrollment reports unavailable browser storage, free storage and retry; the browser attempts to revoke the enrollment and retains failed cleanup privately in the open window.
Subscribe and disable reject bodies larger than 32 KiB while streaming; authenticated processing allows 6 MiB to accommodate the dispatcher's Unicode escaping.
Recipient pagination and 500-row enqueue batches prevent REST row limits from omitting later installations.
If a recipient page or enqueue batch fails, heat does not advance, and retrying the snapshot reuses already queued deliveries without duplicating them.
Heat-state reads also paginate; any failed page stops processing before transitions are enqueued or heat advances.
An observation already older than or equal to a deal's recorded observation is skipped, while existing outbox deliveries still drain.
The freshness check does not serialize concurrent processors, so preserve the workflow's single-scrape concurrency boundary.

### A publication request fails after uploading objects

A failed response does not prove that database registration failed, and another publisher may already be using the same immutable objects.
The function therefore retains uploaded objects on request failure; retrying the same publication can reuse them safely.
Uploads that never become registered may remain as orphans.
Any orphan cleanup must be separately authorized and reconcile all publication references while publication is paused; never delete objects solely because their uploading request failed.

### The Supabase CLI no longer knows the local project

Relink the intended project through the CLI and keep the regenerated `supabase/.temp/` metadata untracked.
Do not copy another operator's linkage metadata into the repository.

Update this document when workflow triggers, scheduler ownership, environment-variable responsibilities, migrations, Edge routes, deployment targets, rollout order, rollback rules, monitoring, or recurring failure handling changes.
