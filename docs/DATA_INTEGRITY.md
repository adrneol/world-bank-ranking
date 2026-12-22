# Data Integrity

How the application protects numerical correctness from World Bank response to rendered chart — and how to verify it yourself.

## Ingestion integrity

- **Canonical registry:** the 20 production indicator codes are frozen in `backend/src/config.js`; production refuses non-canonical substitution (see [Configuration Guide](../CONFIGURATION_GUIDE.md)).
- **Source validation:** every World Bank payload envelope is structurally validated (incl. the API’s HTTP-200 error-envelope shape), pagination metadata (`page/pages/per_page/total/lastupdated`) must prove completeness per indicator, and row identity (country ISO3 × indicator × year) is checked before staging. Nulls are skipped as missing — never stored as 0; non-finite/invalid rows are counted and excluded; genuine zeros and negatives are stored with indicator-specific semantics.
- **Universe:** `countries.is_aggregate` is computed centrally from World Bank metadata; aggregates may be stored (typed, auditable) but are **never ranked**. Blank-ISO3 and unknown-country rows are excluded with counters (`fetch_runs`, `ingest_year_stats` per year×metric).
- **Acquisition and replay provenance:** the successful run persists one shared source-check identity, timestamp, logical acquisition origin and eligibility reason plus declared/received totals and declared/fetched pages for each requested indicator; actual per-target HTTP counters remain separate. `G.pagination_provenance` requires compatible evidence, including the original universe snapshot. Legacy replays with zero pagination/request counters cannot establish a source clock. A verified, scope-compatible committed peer may supply original evidence only after validating its current content and coverage; legacy direct-run evidence is retained at its original resolution. Otherwise a validated reacquisition is required.
- **Vintage protection:** persisted per-indicator committed floors reject regressing candidates (one recheck, then refusal) so a stale upstream response cannot overwrite newer published data in either store.
- **Atomic publication:** one transaction per store covering observation deltas (exact-diff only), metadata diffs, run/audit records and the derived `dataset_state` row — rollback restores the entire previous dataset. `content_version` increments exactly when content changed; integrity proof (`integrityVerifiedContentVersion`) is stamped only after the expensive battery passes for that generation.

## Read-path integrity

Calculations read stored unrounded REAL values in bounded, parameterized queries (single-snapshot reads where cross-table consistency matters); `value_raw` is audit evidence only. Missing ≠ zero ≠ unavailable is preserved end-to-end: transforms return explicit reason codes (`missing_base_value`, `zero_base_for_percent_change`, `sign_change_across_endpoints`, `incomplete_period`, …) which the UI surfaces instead of blanks or fabricated numbers. Compare like-for-like transformed rankings freeze the mathematically valid country cohort across their intervals while preserving raw-complete member coverage for groups. Reserve-growth Movement uses the same calculable-interval requirement and explains sign-domain failures separately from missing observations. Negative reserve observations remain stored and inspectable. Compare/group results disclose partial coverage and block dependent calculations.

## Verification tooling

- `npm run db:verify` — read-only per-store report (availability, observation count, vintage, generation, last economic write, lock state, latest run outcome and pagination verification). Exit 1 if any configured store is unavailable.
- `npm run db:verify -- --compare` — full economic-content comparison of both stores: per-indicator row/value/vintage equality, SQLite-vs-Turso SHA-256 fingerprints, metadata equality, content-generation stability check and a separate freshness stability observation across the scan. Exit 2 unless `verified && identical`.
- `npm run db:snapshot -- --out <file>` — consistent `VACUUM INTO` snapshot + `PRAGMA quick_check` (never copy live WAL files by hand).
- `GET /api/data-status`, `GET /api/integrity`, Audit workspace — serving-store freshness/generation/integrity without triggering refreshes.
- Fixture tests (`backend/test`, `frontend/src/**/*.test.*`) recompute expectations from raw fixture observations — numerical regressions fail the suite (see [Testing](TESTING_AND_VALIDATION.md)).

## Dated verification evidence (2026‑12‑20)

A controlled live verification on 20 December 2026 (recorded in project history) found: local serving mode; both stores configured/available; **230,291 observations per store; 20 indicators; 460,582 rows compared; identical fingerprints; 0 differing indicators/vintages/metadata; successful unchanged refresh with 0 economic upserts; locks released**. This is **dated evidence about that dataset**, not a standing claim — re-run `db:verify -- --compare` for current truth. Note also: at that time the two stores’ generation numbers differed while content matched, which is correct behaviour (generations are per-store publish counters).

## Dated Update 014 evidence (2026-12-22)

The read-only production comparison checked 230,291 observations per store across all 20 indicators. The exact country, indicator, numeric, raw-decimal and source-vintage fingerprints matched. Turso's latest legacy replay had zero pages and requests, so `G.pagination_provenance` failed even while the other checks passed. Local SQLite's last direct check had valid counters. A separate read-only World Bank audit retrieved 351,120 source rows over 20 complete series. All 230,291 stored values, raw strings and vintage stamps matched the accepted source rows.

On disposable consistent copies of the actual-size dataset, peer evidence repair wrote zero economic observations and kept the original source-check time. Empty SQLite reconstruction wrote 230,291 observations with zero source requests. New fixtures test direct and replay publication in both serving modes. These are controlled verification results. The hosted implementation requires deployment and observed maintenance before its repair can be confirmed in production.

## Update 015 scheduling evidence (2026-12-22)

Read-only production records show local manual run 103 and Turso replay 105 shared the validated source check at 16:30:05.174 UTC. Turso run 106 replayed a second 41-request acquisition at 16:33:19.744 UTC and local peer run 104 copied its new identity. Both visible stores retained the same exact 230,291-observation fingerprint and economic write times. The earlier direct source audit in Update 014 established the values at that same fingerprint and WDI vintage.

The three-store fixture reproduces the extra acquisition when the hosted private SQLite has valid older evidence and differs while inside TTL. The corrected coordinator uses the newer compatible committed Turso check to update that SQLite with the existing delta publisher. A superseded staged retry cannot replace a more recent shared acquisition. Persisted generation integrity evidence is reused only when the content version and vintage match. Live Render logs/private peer state are still required for production acceptance of the corrected behavior.

## What verification cannot prove

Passing fixture tests prove the algorithms on controlled inputs; `db:verify` proves the two stores match each other and their own metadata. Neither proves the World Bank upstream is currently healthy (a 502/outage leaves valid-but-stale data serving), nor that a hosted SQLite file sits on a real persistent volume — both need the operational checks in [Operations](OPERATIONS_GUIDE.md).
