# Testing and Validation

## Suites and exact commands

```powershell
cd backend
npm test            # node --test "test/**/*.test.js" with isolation preload
npm audit

cd ..\frontend
npm test -- --pool=threads --maxWorkers=2
npm run lint        # oxlint
npm run build
npm audit
```

Browser checks (repo root, Playwright + Chromium installed):
`python frontend/test/chart_browser.py` (six chart workspaces × 8 widths × both themes vs disposable fixture) and `python frontend/test/refinement_browser.py --snapshot <disposable-backup> --phase after --output <evidence-dir>`.

## What is covered

- **Backend unit/integration:** domain transforms/YoY/ranking/coverage, regime/registry capability gates, compare planning/universes, Movement engines per family, API validation/rate limits/trusted ingress, refresh locking/retry/transport failures, dual-store publication/recovery, content equivalence/fingerprints, config/env documentation assertions (every template key must appear in root `CONFIGURATION_GUIDE.md`), security (refresh auth, CORS allowlist, health hygiene). Tests use disposable databases + stubbed World Bank HTTP (`test/isolation.js` clears remote credentials) — **never point them at live stores**.
- **Frontend:** Vitest/jsdom component + hook + config tests (methodology tree derivation and coverage incl. Compare-operation entries, compare method mapping, chart adapters/interactions, year availability, geo/init, responsive/themes), plus the Playwright browser matrices above against disposable fixtures with live refresh disabled.
- **Numerical validation:** expectations are recomputed from raw fixture observations (e.g. `refinementSnapshotAudit.mjs` reconciles ratios/peers independently); golden-fixture style assertions pin formulas, denominators and tie-breaks.
- **Analytical corrections** — Compare fixtures test mathematically common ranking membership separately from raw group coverage, reserve-stock basis mapping and sign-domain guards, unavailable cross-currency absolute gaps and ranks, and the units of rate/index differences through the API and frontend.
- **Hosted SQLite configurations** — `backend/test/ephemeralSqlite.test.js` exercises production-mode storage eligibility, boot with a fresh primary and missing temporary peer, fallback validation, recovery and simulated filesystem loss using disposable files and a fixture source.
- **Startup bounds and recovery (Update 012)** — `backend/test/bootBoundedInit.test.js` spawns real server processes against blackholed/refused/healthy primaries (bounded degraded boot, healthy boot, deferred ephemeral peer creation, `DB_INIT_TIMEOUT_MS` validation); `backend/test/degradedRecovery.test.js` covers degraded re-probe promotion/cooldown and lock-lease status fields; frontend `readRecovery` startup-policy tests cover the 150 s bootstrap window, its bound, and immediate permanent-error failure.

## Interpreting results honestly

Passing tests prove implemented behaviour on controlled inputs — they do **not** prove hosted persistence, live World Bank health, or Turso reachability. Historical counts (e.g. audit-era tallies) are tied to their commit/date and must not be quoted as current-tree results; this guide deliberately avoids a standing count. For current-tree truth, run the suites above on the exact commit and record results with the commit hash. Live-state truth comes from `db:verify`/`--compare` and Status, with the same none-live-writes caution as elsewhere.
