# Deals Velocity

Deals Velocity is an independent, experimental dashboard that calculates activity trends for deals appearing on the Slickdeals frontpage.
A scheduled collector keeps a bounded rolling history in Supabase, while a dependency-light browser app provides search, posted-time filters, sorting, pagination, Web Push notifications, and private per-browser features.

Deal information and community-vote counts originate from [Slickdeals](https://slickdeals.net/) and are transformed into independently calculated metrics.
This project is not affiliated with, endorsed by, sponsored by, or operated by Slickdeals, LLC, and Slickdeals-related marks belong to their respective owner.
Displayed information is time-sensitive and may be incomplete or inaccurate, so verify a deal on its linked source and retailer pages before acting.
Anyone operating or deploying this project is responsible for authorization and compliance with applicable website terms, robots instructions, intellectual-property rights, and law.

## Product behavior

- Deal cards show the current frontpage observation, calculated discount, vote movement, and a heat label derived from recent velocity.
- The gear in the upper-right corner opens velocity settings, while Deal Bell opens notification preferences.
- Velocity settings lets each browser define six increasing heat thresholds, with defaults of 2, 3, 4, 5, 6, and 7 votes gained per ten minutes from Warming through Inferno.
- Saved thresholds apply immediately to cards and Keep Tabs, and sync to that device's Deal Bell installation when notifications are enabled and online.
- Momentum Story derives a compact cadence chart from sixteen fixed half-hour vote buckets in the existing rolling state.
- Keep Tabs stores up to five accountless rules in one browser and synchronizes only push-enabled rule projections when the user enables the Deal Bell.
- Since You Were Away compares the current snapshot with the last snapshot visibly acknowledged by the same browser and reports new, heated, cooled, departed, and high-movement deals.

Background refresh failures keep the last successful count visible and show a retrying status until the next successful poll.

Keep Tabs rules and catch-up baselines do not sync across devices.
“Left the frontpage” means only that a deal is absent from the current frontpage snapshot; it does not claim that the deal expired or became unavailable.
The first observation of an empty deployment or newly seen deal seeds history, so comparison-based velocity appears only after a later observation.

## System overview

1. An operator-managed external scheduler dispatches [the scrape workflow](.github/workflows/scrape.yml), which is itself manual-dispatch only.
2. [`scripts/run_scrape.py`](scripts/run_scrape.py) retrieves private rolling state, fetches the Slickdeals frontpage once, and enriches the observation.
3. The authenticated `deal-data` Edge Function validates and atomically registers an immutable public snapshot, private compact state, and public publication pointer.
4. Notification processing runs only after publication succeeds and remains best effort.
5. The static browser app polls the small publication pointer every minute and downloads a snapshot only when its version changes.
6. Render builds authored files into ignored `site/dist/`; scrape runs do not rebuild the site or commit generated data.

The compact state retains 48 observations, which is about eight hours at the intended ten-minute cadence.
See [Architecture](docs/architecture.md) for component contracts and [Operations](docs/operations.md) for configuration, deployment, and recovery procedures.

## Repository map

| Path | Responsibility |
|---|---|
| `scraper/` | Frontpage parsing, velocity calculations, heat labels, and Momentum payload construction. |
| `scripts/run_scrape.py` | One-shot state retrieval, scraping, publication, and best-effort notification dispatch. |
| `site/src/` | Authored HTML shell and Tailwind source CSS. |
| `site/public/` | Authored browser, PWA, feature, icon, and asset sources. |
| `site/scripts/` | Static build copying, runtime-config generation, and deterministic test discovery. |
| `site/tests/` | Dependency-free frontend, feature, notification, and build tests. |
| `supabase/functions/` | Authenticated publication and notification Edge Functions. |
| `supabase/migrations/` | Ordered storage, schema, permission, and durable-outbox migrations. |
| `tests/` | Python parser, velocity, Momentum, and scraper-orchestration tests. |

## Local development

Use Python 3.12 or newer and Node.js 22.13 or newer with npm.
The local Edge handler tests use Node's built-in TypeScript stripping and mocked service boundaries.
The commands below are PowerShell examples from the repository root.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-scraper.txt
npm --prefix site ci
```

Watch Tailwind and regenerate ignored `site/public/style.css` while editing styles:

```powershell
npm --prefix site run dev
```

Build the production-shaped static output in ignored `site/dist/`:

```powershell
npm --prefix site run build
```

Serve `site/dist/` with any local static server for browser testing.
Running the real scraper can mutate configured Supabase data and possibly dispatch notifications, so follow [Operations](docs/operations.md#controlled-scrape) and use non-production services unless production mutation is explicitly authorized.

## Verification

Run the relevant focused test first, then the complete local matrix when a change crosses component boundaries:

```powershell
.\.venv\Scripts\python.exe -B -m unittest discover -v
npm --prefix site test
node --test supabase/functions/deal-data/logic.test.mjs
npm --prefix site run build
git diff --check
```

`npm --prefix site test` discovers direct `site/tests/*.test.js` and `*.test.mjs` files in deterministic order.
The deal-data logic suite lives beside its Edge Function and must currently be run explicitly.
Browser-visible changes also require built-app checks at relevant mobile, desktop, high-zoom, keyboard, forced-colors, reduced-motion, and TV states.

## Generated and local state

Do not hand-edit or commit `site/dist/`, `site/public/style.css`, `site/public/data/*.json`, installed dependencies, Python caches, `.env`, or `supabase/.temp/`.
The build regenerates static output and browser-safe runtime configuration from authored sources and environment variables.
Each operator links Supabase locally; CLI linkage and version metadata are intentionally untracked.

## Documentation

- [Architecture](docs/architecture.md) owns component boundaries, data flow, public interfaces, persistent browser contracts, and system limits.
- [Operations](docs/operations.md) owns environment-variable responsibilities, external scheduling, deployment, verification, rollback, and troubleshooting.
- [AGENTS.md](AGENTS.md) gives coding agents repository-specific navigation, coupling, safety, and validation rules without duplicating the two canonical documents.

Update this README when product purpose, public feature scope, prerequisites, quick-start commands, or the canonical verification matrix changes.
