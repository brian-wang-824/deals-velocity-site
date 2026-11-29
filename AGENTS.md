# Repository instructions

## Scope and sources of truth

These instructions apply to the entire repository.
Read [`README.md`](README.md) first, use [`docs/architecture.md`](docs/architecture.md) for durable contracts, and use [`docs/operations.md`](docs/operations.md) for configuration and deployment work.
Treat implementation, tests, migrations, and deployment configuration as authoritative when prose conflicts with current behavior.
Use issues or an explicitly approved work package for transient status; do not create checked-in active-work documents by default.

## Repository map

- `scraper/` owns frontpage parsing, velocity labels, and Momentum payload construction.
- `scripts/run_scrape.py` owns one-shot state retrieval, scraping, publication, and post-publication notification dispatch.
- `site/src/` contains the authored HTML shell and Tailwind input.
- `site/public/` contains authored browser and PWA sources, including independently loaded files under `site/public/features/`.
- `site/scripts/` owns build copying, runtime-config generation, and frontend test discovery.
- `site/tests/` contains dependency-free Node tests and fixtures.
- `supabase/functions/` contains Edge entry points and pure contract logic, while `supabase/migrations/` contains ordered database history.
- `tests/` contains the Python suite, and `.github/workflows/scrape.yml`, `render.yaml`, and `supabase/config.toml` are deployment entry points.

## Source and generated boundaries

- Never hand-edit or commit `site/dist/`, `site/public/style.css`, `site/public/data/*.json`, dependency directories, Python caches, `.env`, or `supabase/.temp/`.
- Change authored files or build logic, then run `npm --prefix site run build` to regenerate ignored output.
- The build copies the full `site/public/features/` subtree and generates a sorted feature manifest from direct production `.js` entries, so do not hand-list feature entries in HTML or the static copy list.
- Each feature entry owns and loads its own CSS file.
- Preserve `site/package-lock.json` unless an intentional dependency change requires regeneration.
- Treat applied migration files as historical records; add a new ordered migration instead of rewriting an existing migration unless the deployment history is explicitly known to permit it.

## Coupled contracts

- Compact state and publication bounds are mirrored across `scripts/run_scrape.py`, `scraper/momentum.py`, and `supabase/functions/deal-data/logic.mjs`.
- Velocity defaults and classification must agree across `scraper/velocity.py`, browser settings, and notification logic; Settings displays votes per ten minutes while persisted and API thresholds use votes/hour.
- A publication-shape change must update the producer, Edge validator, browser normalizer, compatibility behavior, and their tests as one unit.
- `momentum_story.sparkline_votes` spans `scraper/momentum.py`, `scraper/velocity.py`, `supabase/functions/deal-data/logic.mjs`, and `site/public/features/momentum-story.js`.
- Keep Tabs matching and validation deliberately exist in browser and trusted server runtimes, with parity protected by `site/tests/fixtures/deal-radar-parity.json` and the focused Radar tests.
- Preserve internal and persisted `deal-radar` identifiers even though the public product name is Keep Tabs.
- Notification delivery and outbox semantics are coupled to the notification Edge Function and ordered notification migrations; migration-source assertions are protective tests, not stale code.
- `tests/__init__.py` is part of the current root-level `unittest` discovery layout and must remain unless discovery is deliberately replaced and verified.

## Browser behavior

- Browser assets are classic scripts loaded in the order declared by `site/src/index.html`; do not convert one file to ESM or reorder scripts without updating build and test contracts.
- Preserve the frozen `window.DealsVelocityApp` feature seam and the notification adapter exposed by `site/public/notifications.js`.
- Keep feature entries compatible with the existing classic-script and TV-browser target; do not introduce optional chaining, nullish coalescing, or numeric separators without an explicit compatibility decision and built-browser verification.
- Optional browser capabilities must fail locally without breaking the core deal list.
- Since You Were Away requires IndexedDB for atomic cross-tab acknowledgement and intentionally has no `localStorage` fallback.
- Web Push must remain feature-detected and optional, and iPhone or iPad support still depends on Home Screen installation.
- Check responsive layout, keyboard and focus behavior, accessible names, forced colors, reduced motion, empty/error/disabled states, and `?tv=1` when a change affects them.

## Verification

Run the narrowest affected test first, then the complete relevant matrix from the repository root:

```powershell
.\.venv\Scripts\python.exe -B -m unittest discover -v
npm --prefix site test
node --test supabase/functions/deal-data/logic.test.mjs
npm --prefix site run build
git diff --check
git status --short --branch
```

`npm --prefix site test` discovers only direct `site/tests/*.test.js` and `*.test.mjs` files.
The deal-data logic test is outside that runner and must be invoked explicitly.
The production build writes ignored files, so run it for implementation or release verification rather than a strictly read-only audit.

## External effects and secrets

- Do not run `scripts/run_scrape.py` casually because it reads and writes configured Supabase state and may dispatch notifications.
- Database pushes, secret changes, function deployments, workflow dispatches, Render deployments, notification delivery, production reads, and production writes require explicit authorization.
- Use configured non-production services for controlled scrape testing unless production mutation is explicitly in scope.
- Never read, print, copy, or commit `.env` or secret values.
- Only the browser-safe publication URL, snapshot base URL, publishable key, notification function URL, and VAPID public key may enter generated static configuration.
- Preserve the empty-scrape fail-safe and the boundary that notification failure cannot undo a successful publication.

## Documentation maintenance

- Update `README.md` for public behavior, prerequisites, quick-start commands, or the canonical verification matrix.
- Update `docs/architecture.md` when component flow, interfaces, schemas, persistence, privacy boundaries, feature semantics, or hard limits change.
- Update `docs/operations.md` when workflow triggers, scheduler ownership, environment variables, migrations, routes, deployment, rollback, or monitoring changes.
- Update this file only when repository navigation, generated boundaries, coupling rules, required checks, or external-effect boundaries change.
