# Codebase Guide

Navigation map for maintainers. Paths are relative to the repository root. Generated files, `node_modules/`, `dist/` and lockfile internals are excluded; tests are mapped by area (see end).

## Where do I debug…?

| Symptom | Start here |
|---|---|
| Wrong number/formula | `backend/src/domain/transforms.js`, `yoy.js`, then the family engine (`*Movement.js`); cross-check `backend/test/transforms.test.js` + family tests |
| Rank disagreement | `backend/src/domain/ranking.js` (+ `yoyRanking.js`), `backend/src/services/fullRanking.js`/`rankVerification.js`; denominator in `domain/coverage.js` |
| Stale database | `backend/src/wb/ingest.js` (refresh/TTL), `services/maintenance.js`, Status fields via `services/statusCache.js`; `npm run db:verify` |
| Sync/failover failure | `backend/src/services/refreshTargets.js`, `backend/src/db/index.js` (mode/probes), `backend/src/wb/ingest.js` (locks/cooldowns) |
| TTL not firing | `backend/src/config.js` (`CACHE_TTL_HOURS`, `WB_AUTO_*`), `server.js` boot + `services/maintenance.js` |
| Chart rendering | `frontend/src/components/charts/*` (`chartData.js`, `UnifiedAnnualPlot.jsx`, `AnnualChart.jsx`, `BarComparisonChart.jsx`), `ChartControls.jsx` |
| API authorization | `backend/src/services/proxyIdentity.js`, `server.js` ingress middleware, `frontend/server/apiForward.js` |
| Configuration | `backend/src/config.js` (single loader; read it first), root `CONFIGURATION_GUIDE.md` |
| Deployment | `frontend/vercel.json`, `frontend/api/*`, `frontend/server/*`, `frontend/vite.config.js` |

## Backend (`backend/src/`)

- `server.js` — Express app factory + boot: CORS/JSON limits, trusted-ingress gate, rate-limited public reads, all `/api/*` routes (human + `/api/public/*` aliases), health/capabilities, geo, integrity, `POST /api/data/refresh`, gated dev hooks, startup TTL check + maintenance loop, failover/recovery orchestration.
- `config.js` — **single configuration source**: `.env` load (skipped in tests), typed env parsers, canonical indicator codes + immutable-in-production guard, the 20-metric subject registry (units, types, valid changes, aggregation, direction, bases), defaults. Change indicator meaning here or nowhere.
- `db/schema.sql` — tables/indexes (`countries`, `indicators`, `observations`, `fetch_runs`, `ingest_year_stats`, `refresh_locks`, `dataset_state`) with design notes (missing≠0, REAL+`value_raw`, derived dataset-state semantics).
- `db/index.js` — libSQL handle creation, `resolveDbMode`, init/ping, recovery probes, SQLite storage eligibility and separate persistent-location verification, disposable DBs for tests.
- `db/driver.js` — execution helpers incl. read-retry behaviour.
- `db/repository.js` — all SQL: countries/indicators/observations CRUD, dataset-state derivation, coverage/year queries, fingerprints + `compareDatasetContent`, refresh-run/lock persistence.
- `db/metrics.js` — statement/round-trip observation wrapper used by benchmarks/tests.
- `domain/` (pure, no I/O) — `transforms.js` (capability-gated transform engine + formulas + half-open periods), `yoy.js`, `ranking.js`, `yoyRanking.js`, `universe.js` (eligibility), `coverage.js`, `comparison.js`, `periods.js`, `calendar.js`, `format.js`, `compareAnalysis.js` (Compare planner: operation/year-role rules), `compareBasis.js`, `compareUniverse.js`, `growthComparison.js`, and family engines `pricesMovement.js`, `tradeMovement.js`, `capitalMovement.js`, `fxMovement.js`, `externalMovement.js`, `populationMovement.js` (each: bases, formulas, required sequences, ranking, LOO benchmarks).
- `wb/client.js` — World Bank API client: URL building, envelope validation (incl. HTTP-200 errors), pagination completeness, retries/backoff/`Retry-After`, timeouts, acquisition deadline.
- `wb/ingest.js` — refreshData orchestration: lock, shared acquisition, vintage guard/recheck, per-store compare + atomic delta publication, run records/timing, cache-status. `wb/observationDelta.js` — exact-diff computation. `wb/vintage.js` — vintage parsing/ordering.
- `services/` — analytical layer: `availability.js`, `comparisonService.js`, `entityCompare.js` + `entities.js` + `compareCache.js` + `compareMovementBasis.js` (Compare incl. group series/like-for-like), `focusCountry.js`, `focusHistory.js`, `fullRanking.js`, `rankVerification.js`, `yoyVerification.js`, `indiaYearly.js`, `coverageService.js`, `periodService.js`, `growthComparisonService.js`, family services (`prices/trade/capital/fx/external/populationMovementService.js`), `yearsCache.js`, `statusCache.js`, `singleFlight.js`, `integrity.js` (+ `maintenance.js` integrity persistence), `geo.js`, `attribution.js`, `vintage.js`, `proxyIdentity.js` (signed identity), `refreshTargets.js` (dual-store peer handles).
- `scripts/` — operator CLIs: `ingest.js`, `refreshViaHttp.js`, `verifyDatabases.js`, `snapshotDatabase.js`, `createSnapshot.js`, `liveAudit.js` (see CLI Reference).
- `test/` — `node --test` suites by area (domain/numerical, per-family Movement + APIs, refresh/TTL/locks/recovery, dual-store equivalence, security/config, frontend-contract tests run in Node); helpers (`isolation.js` preload clearing credentials, `testDb.js`, `configuredDb.js`, `stubWorldBank.js`, `equivalence.js`, `chartBrowserServer.mjs`, `refinementSnapshotAudit.mjs`) and fixtures (`snapshot.js`, `wb-snapshot.json`, `phase5.js`, `totalGdp.js`, `edgeCases.js`). `bench/` — disposable benchmarks (`run.js`, `storage.js`, `refresh.js`).

## Frontend

- `src/main.jsx`, `src/App.jsx` — shell: URL-mirrored filter state, view routing (Home/Guide/Methodology/About + 9 analytical views), lazy sections, economy initialization, year-availability scoping, passive generation watcher, header/drawer/theme.
- `src/config/` — `metrics.js` (display registry hydration from `/api/indicators`, metric families, Movement/Compare basis+operation derivation), `methodology.js` (Methodology tree from backend catalogs + capability-derived GDP/Compare bases), `methodologyDetails.js` (concise per-basis prose), `site.js` (public metadata parsing/validation), `publicPages.js` (view titles/paths), `publicAccess.js`.
- `src/api/client.js` (+ `readRecovery.js`) — typed GET client (timeouts, ApiError), passive data-status reads, refresh action. `src/hooks/` — `useApi`, `useYearAvailability`, `useEconomyInitialization`, `usePublicApiAvailability`, `useDebouncedValue`, `useMediaQuery`, `researchPreferences.*`.
- `src/sections/` — one component per workspace piece: `Home`, `Guide` (seven-chapter visual walkthrough: Getting started, Overview, Movement, Compare, Data, Rank, YoY; static, example presets via `App.jsx`), `Methodology`, `About`, `Overview` (+`OverviewHistory`, `YearComparison`, `overviewContext`), `YearlyTable` (Data), `FullRanking`/`LevelVerification` (Rank), `RankMovement` (Movement incl. subject dispatch), `YoyRanking`/`YoyVerification`, `Compare`, `Coverage`, `AuditSource`, `DataStatus`, subject panels (`Prices/Trade/Capital/Fx/External/PopulationMovement`, `SubjectInsight`).
- `src/components/` — pickers/controls (`FocusPicker`, `MetricPicker`, `EntityPicker`, `SearchableSelect` via `controls.jsx`, `Tabs`, `NavDrawer`, `ThemeToggle`, `MouseScrollSupport`), evidence (`AnalyticalTable`, `RankingEvidence`, `IndicatorMonitor`, `RefreshHistory`, `FailureDetails`, `BootstrapStatus`), `MovementCards`/`MovementComparison`, `ui.jsx` shared primitives; `charts/` — `UnifiedAnnualPlot`, `AnnualChart`, `IntervalLineChart`, `SlopeChart`, `BarComparisonChart`, `TimeSeriesChart` (legacy), `ChartCard`/`ChartControls`/`ChartLegend`, geometry/data/format/theme helpers in `annualGeometry.js`, `chartData.js`, `chartFormat.js`, `chartTheme.js`, `AnnualSeriesMarker`.
- `src/utils/` — `yearSelection.js` (latest/auto semantics), `refreshGeneration.js` (dataset fingerprinting), `headerContext.js`, `format.js`, `compareFormat.js`; `src/services/economyLocation.js`.
- `api/` (Vercel functions: `research.js` forwarding entry, `public-documents.js` document rendering, `location.js`), `server/` (`apiForward.js` allowlist+signed forwarder, `apiCatalog.js`, `documentHtml.js`, `publication.js`, `locationPlugin.js`), `public-pages.js`, `data-catalog.json` (public API catalog), `vite.config.js` (dev proxy + signed loopback forwarder + document plugins), `vercel.json` (functions/rewrites), `vitest.config.js`, `vitest.setup.js`, `.oxlintrc.json`.
- `test/` — Playwright Python matrices (`chart_browser.py`, `refinement_browser.py`).

## Tests

Backend: `backend/test/*.test.js` grouped by domain/family/refresh/security/config (run: `cd backend && npm test`). Frontend: colocated `frontend/src/**/*.test.{js,jsx}` (run: `cd frontend && npm test`). Browser: `frontend/test/*.py` (see Testing guide). Start from the test file sharing the name of the source file you’re changing.
