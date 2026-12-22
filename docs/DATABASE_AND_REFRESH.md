# Database and Refresh

## Stores and serving modes

Storage is libSQL in two interchangeable deployments, **local SQLite file** and **Turso cloud**. `backend/src/db/index.js` resolves the serving store. An explicit `DB_MODE=local|turso` wins, while an empty value means automatic selection (Turso when URL configured, else local). Invalid values fail startup. Serving selection, freshness, and maintenance are independent decisions. Whichever store serves reads, **every configured, eligible and reachable store is maintained** by refresh. A local backend and a Render backend can share Turso while each maintains its own distinct SQLite file. The shared Turso database is the cross-process coordination authority. See [storage eligibility](ARCHITECTURE.md#4-coordinated-dual-database-refresh).

Schema (`backend/src/db/schema.sql`): `countries` (with centrally computed `is_aggregate`), `indicators`, `observations` (PK country×indicator×year; `value` REAL for queryable arithmetic + `value_raw` TEXT audit string; `wb_last_updated` vintage per row; `fetched_at` economic-write time), `fetch_runs`, `ingest_year_stats`, `refresh_locks` (single-row mutex), `dataset_state` (derived single row: observation count, max fetched/vintage, per-metric years JSON, `content_version`, integrity proof).

## Freshness and publication facts

| Concept | Meaning | Source field |
|---|---|---|
| **Source vintage** | World Bank release date of the data (`lastupdated`) | `wb_last_updated` / `max_wb_last_updated` |
| **Successful source check** | Time of the validated World Bank acquisition, shared by every eligible store that commits its evidence | `fetch_runs.progress_summary.sourceCheck.checkedAt` (`lastSuccessAt`); verified legacy direct runs use their recorded completion |
| **Local refresh attempt** | Local attempt start, completion and outcome, including peer-only synchronization | `fetch_runs.started_at`, `completed_at`, `status`, `trigger` |
| **Economic data modification** | Last time an observation value was actually written | `dataset_state.max_fetched_at` |
| **Dataset publication / generation** | Content generation; +1 only when a publish rewrote observations or country/indicator metadata | `dataset_state.content_version` (`vN`, starts 1) |
| **Database synchronization** | Both stores hold identical economic content (proven by fingerprint/full compare) | `db:verify -- --compare` result |
| **Serving selection** | Which store answers analytical reads right now | resolved `DB_MODE` / data-status provider |

Consequences: generations may differ between stores while content is identical (each store counts its own content-changing publishes); a fresh check timestamp does not mean new economic data; a newer vintage with identical rows still advances freshness (and per-row vintage stamps) without economic rewrites.

## TTL and scheduling

`CACHE_TTL_HOURS` (default 24) defines eligibility: when `lastSuccessAt` is older than the TTL, the next maintenance tick (60s server cadence, `services/maintenance.js`, only while the process runs and `WB_AUTO_REFRESH_ON_STALE` is on) starts a refresh through the same locks/cooldowns as manual refresh. Startup performs the same check (`WB_AUTO_INGEST_ON_EMPTY` for empty stores). Signed public and `readOnly=1` requests are passive. The existing direct, allowlisted GET fallback checks the same clock and lock after expiry. If the process is suspended/stopped/outaged, checks simply wait — expiry guarantees eligibility, never execution at an exact instant. The maintenance loop also checks the non-serving store when the serving store is fresh, so the peer does not silently go stale.

When an eligible temporary SQLite peer disappears after a cold restart, the maintenance tick reconstructs it from sufficiently fresh, fully validated Turso content when the configured indicator/range scope, current integrity, persisted acquisition audit, per-year counts, and vintage floors establish safe replay. An older eligible SQLite peer is brought current by the same incremental delta publisher, including when the private peer is within its own TTL but Turso holds a newer compatible verified acquisition. When the stores already hold identical content, reconciliation publishes only the corresponding acquisition evidence and coverage audit. The source clock retains its original value. Automatic peer reconciliation uses the newest compatible committed acquisition. A catalog or out-of-scope conflict, interrupted copy, or temporarily inaccessible peer defers peer work while valid data remains available. When no usable validated acquisition exists, the TTL expires, the required source scope is incompatible, or confirmed primary/vintage divergence requires source validation, a fresh acquisition has an explicit recorded reason. Recovery never directly replaces a divergent Turso primary with a local snapshot.

Turso's lease is reserved first and retained until every reachable publication completes. Every automatic source decision and staged retry rechecks reachable committed source evidence after the shared lease is acquired. A staged retry that has been superseded by a newer acquisition is discarded and reconciled from the committed evidence. Already current targets are skipped. Single-store automatic acquisition also rechecks freshness under its own lease. Peer discovery runs on the existing maintenance cadence, with cooldown on failed or unavailable peers. A fresh serving store can continue independently while its peer is unavailable.

**Startup bounds and degraded recovery (Update 012).** Pre-readiness Turso initialization runs under `DB_INIT_TIMEOUT_MS` (default 30000 ms), enforced by aborting the underlying HTTP requests — an unresponsive primary therefore degrades within the bound instead of pending readiness indefinitely, and no serving read waits on it. Degraded mode re-probes the primary on the 60 s maintenance cadence (single-flight, fresh handle, same bound) and promotes a validated primary automatically; a reachable-but-empty primary recovers through the normal empty-store rules. Remote refresh locks keep their 30-minute lease after an interruption (status exposes lock age/remaining lease); serving never waits on the lock.

## Refresh execution (dual-store)

1. **Lock:** single-row `refresh_locks` + in-process flight guard; concurrent/manual duplicates get 409/deferral with persisted cooldown — never parallel publishers.
2. **Shared acquisition:** country metadata + all requested indicators (20 by default), complete pagination validated per indicator (`wb/client.js`: envelope checks incl. HTTP-200 error envelopes, bounded retries with jitter, `Retry-After`, acquisition deadline ≥10 min / 3 retry budgets). One acquisition serves all targets. Its identity, check timestamp and actual per-indicator pagination evidence travel with the validated staged payload into each successful atomic publication. A replay target retains zero local HTTP requests. The `peer` trigger denotes synchronization from committed evidence, `sync` denotes replay of a shared acquired stage, and the acquiring target retains its actual manual/TTL/recovery trigger. New source proof records include logical origin (serving provider and acquisition target) and eligibility reason. The identity is created only after real source requests and complete validation.
3. **Vintage guard:** candidate per-indicator vintages are checked against committed floors in every reachable store before acceptance; a persistently older response cannot advance either store (one recheck per indicator).
4. **Per-store compare + atomic publish:** exact row deltas (100-row observation statements; 500-row SQLite transport batches, 2,000-row network batches; 50-row audit counters). Changed economic rows upsert; provenance-only changes update vintage stamps without touching economic `fetched_at`; unchanged rows are not rewritten (0 upserts on a no-change refresh is success, not failure).
5. **Failure handling:** partial acquisition publishes nothing (`partial` is an attempt status, never the active dataset). A failed target keeps its staged candidate for bounded replay within the original acquisition TTL, provided no reachable newer committed check supersedes it. Persisted retry/cooldown prevents hot-looping a sick source or store. Healthy maintenance uses small run and state lookups without repeated publication, full comparison or integrity scans of an already verified generation.

Manual triggers: `POST /api/data/refresh` (bearer token + rate limit; also Status page “Refresh now” for administrators), `npm run refresh:http` (to a running backend), `npm run ingest` (standalone, backend stopped; `--force` required when Turso is a target). See [CLI Reference](CLI_REFERENCE.md).

## Verification commands

```powershell
cd backend
npm run db:verify               # per-store: configured/available, counts, vintage, generation, locks, latest run, validated pagination and source-check identity (read-only)
npm run db:verify -- --compare  # + full economic equivalence of both stores (exit 2 if not identical/verified)
npm run db:snapshot -- --out <new-file.db>   # consistent SQLite snapshot via VACUUM INTO + quick_check
```

Interpretation details and dated evidence: [Data Integrity](DATA_INTEGRITY.md). Operations from failure states: [Operations Guide](OPERATIONS_GUIDE.md) / [Troubleshooting](TROUBLESHOOTING.md).
