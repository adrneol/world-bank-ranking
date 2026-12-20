# Optimization

Implemented optimizations only, each tied to its workload. Results from different workloads (hosted measurements, local disposable replays, network-shaped simulations, fixtures, browser regressions) are **never merged** into one comparison, and simulated/fixture numbers are never presented as production performance.

## Publication and storage

- **Exact-delta publication** (`wb/ingest.js` + `wb/observationDelta.js`): staged rows are diffed against stored rows inside the publish transaction; only changed economic rows upsert, provenance-only changes update vintage stamps in the same transaction, unchanged rows are untouched. *Measured (historical audit workload):* one changed historical observation mutated 1 row instead of 1,320 (99.92% mutation-proxy reduction); +10 corrections → 10 rows; +49 → 49. Trade-off: comparison reads cost time (visible in run timing as separate `preparation` vs `publication` phases) in exchange for minimal writes and preserved economic timestamps.
- **Batching:** observation statements of 100 rows (SQLite transport batches 500; network clients 2,000 rows to cut round trips), per-year audit counters in 50-row statements. Historical network-shaped workload: observation batches reduced from 184 to 50 for that workload (simulation — labelled as such wherever cited).
- **Dataset-state row:** hot metadata (counts, max vintage/fetch, per-metric years, generation, integrity proof) is derived transactionally into one row (`dataset_state`) instead of repeated full-table scans — dataset-state retrieval collapsed from five calls to one on those paths (code-audited; absent row falls back to scans, never invented values).
- **Audit-row batching:** per-run audit statements fell from 1,320 to 27 on the audited workload (historical measurement, same workload family as above).

## Dual-store refresh

- **Shared acquisition:** one validated World Bank fetch feeds both configured stores; failed targets replay staged candidates to that target only instead of re-fetching. Bounded retries + persisted cooldown/deferral prevent duplicate work and hot loops; refresh deduplication via the single-row lock + single-flight guards.
- **No-op correctness:** a fully unchanged refresh performs **0 economic upserts** while still advancing freshness and releasing locks (verified live 2026‑12‑20 — see [Data Integrity](DATA_INTEGRITY.md) for the dated evidence and exact run timings, which are historical, not guarantees).

## Analytical reads

- **Generation-aware bounded caches + single-flight** (`services/*Cache.js`, `singleFlight.js`): identical concurrent work shares one flight; caches key on `(metric, basis, generation, …)` identity so a new publication can never serve stale analytical results. Read-only transactions keep snapshot consistency for multi-query responses. Overview reads are batched; identical year-availability discoveries are shared rather than refetched per view.
- **Query discipline:** parameterized, projection-limited reads; indexes on `(indicator_id, year, value)` and `(country_id, indicator_id, year)`; no N+1 per-country loops on hot paths (repository layer). Hosted read-only-transaction improvements were measured during the optimization phase on the hosted store (workload-specific figures live in project audit history; treat as historical, re-measure before quoting for capacity decisions).

## Frontend

- **Lazy workspaces/charts:** analytical views and chart code load on demand (`React.lazy` in `App.jsx`); the shell holds UI state only. Chart interactions were regression-checked at Phase 5.1 with **zero additional API/database activity** during validated chart interactions (browser matrix in `frontend/test/chart_browser.py`).
- **Passive freshness watcher:** the 60s `data-status` poll is side-effect-free (excluded from refresh triggers) and remounts views only when the backend generation/provider actually changes.

## Reproducing measurements

`backend/bench/{run,storage,refresh}.js` are deterministic local benchmarks over disposable databases/fixtures (never live stores): statement counts, timings, index/recovery proofs. Browser evidence: `python frontend/test/chart_browser.py` and `refinement_browser.py`. Always record workload, dataset size, environment (local vs hosted vs simulation) and date alongside any number you quote.
