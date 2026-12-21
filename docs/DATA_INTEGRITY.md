# Data Integrity

How the application protects numerical correctness from World Bank response to rendered chart — and how to verify it yourself.

## Ingestion integrity

- **Canonical registry:** the 20 production indicator codes are frozen in `backend/src/config.js`; production refuses non-canonical substitution (see [Configuration Guide](../CONFIGURATION_GUIDE.md)).
- **Source validation:** every World Bank payload envelope is structurally validated (incl. the API’s HTTP-200 error-envelope shape), pagination metadata (`page/pages/per_page/total/lastupdated`) must prove completeness per indicator, and row identity (country ISO3 × indicator × year) is checked before staging. Nulls are skipped as missing — never stored as 0; non-finite/invalid rows are counted and excluded; genuine zeros and negatives are stored with indicator-specific semantics.
- **Universe:** `countries.is_aggregate` is computed centrally from World Bank metadata; aggregates may be stored (typed, auditable) but are **never ranked**. Blank-ISO3 and unknown-country rows are excluded with counters (`fetch_runs`, `ingest_year_stats` per year×metric).
- **Vintage protection:** persisted per-indicator committed floors reject regressing candidates (one recheck, then refusal) so a stale upstream response cannot overwrite newer published data in either store.
- **Atomic publication:** one transaction per store covering observation deltas (exact-diff only), metadata diffs, run/audit records and the derived `dataset_state` row — rollback restores the entire previous dataset. `content_version` increments exactly when content changed; integrity proof (`integrityVerifiedContentVersion`) is stamped only after the expensive battery passes for that generation.

## Read-path integrity

Calculations read stored unrounded REAL values in bounded, parameterized queries (single-snapshot reads where cross-table consistency matters); `value_raw` is audit evidence only. Missing ≠ zero ≠ unavailable is preserved end-to-end: transforms return explicit reason codes (`missing_base_value`, `zero_base_for_percent_change`, `sign_change_across_endpoints`, `incomplete_period`, …) which the UI surfaces instead of blanks or fabricated numbers. Compare like-for-like transformed rankings freeze the mathematically valid country cohort across their intervals while preserving raw-complete member coverage for groups. Reserve-growth Movement uses the same calculable-interval requirement and explains sign-domain failures separately from missing observations. Negative reserve observations remain stored and inspectable. Compare/group results disclose partial coverage and block dependent calculations.

## Verification tooling

- `npm run db:verify` — read-only per-store report (availability, observation count, vintage, generation, last economic write, lock state, latest run outcome). Exit 1 if any configured store is unavailable.
- `npm run db:verify -- --compare` — full economic-content comparison of both stores: per-indicator row/value/vintage equality, SQLite-vs-Turso SHA-256 fingerprints, metadata equality, stability check across the scan. Exit 2 unless `verified && identical`.
- `npm run db:snapshot -- --out <file>` — consistent `VACUUM INTO` snapshot + `PRAGMA quick_check` (never copy live WAL files by hand).
- `GET /api/data-status`, `GET /api/integrity`, Audit workspace — serving-store freshness/generation/integrity without triggering refreshes.
- Fixture tests (`backend/test`, `frontend/src/**/*.test.*`) recompute expectations from raw fixture observations — numerical regressions fail the suite (see [Testing](TESTING_AND_VALIDATION.md)).

## Dated verification evidence (2026‑12‑20)

A controlled live verification on 20 December 2026 (recorded in project history) found: local serving mode; both stores configured/available; **230,291 observations per store; 20 indicators; 460,582 rows compared; identical fingerprints; 0 differing indicators/vintages/metadata; successful unchanged refresh with 0 economic upserts; locks released**. This is **dated evidence about that dataset**, not a standing claim — re-run `db:verify -- --compare` for current truth. Note also: at that time the two stores’ generation numbers differed while content matched, which is correct behaviour (generations are per-store publish counters).

## What verification cannot prove

Passing fixture tests prove the algorithms on controlled inputs; `db:verify` proves the two stores match each other and their own metadata. Neither proves the World Bank upstream is currently healthy (a 502/outage leaves valid-but-stale data serving), nor that a hosted SQLite file sits on a real persistent volume — both need the operational checks in [Operations](OPERATIONS_GUIDE.md).
