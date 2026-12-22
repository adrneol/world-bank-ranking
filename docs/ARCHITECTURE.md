# Architecture

Logical architecture of the implemented system (no aspirational components). Deployment topology is in [Deployment Guide](DEPLOYMENT_GUIDE.md).

## 1. System overview

```mermaid
flowchart LR
  Browser -->|same-origin /api| FE[Frontend SPA<br/>React + Vite]
  FE -->|Vercel functions: allowlist rewrite + signed identity| BE[Backend<br/>Express API]
  BE -->|serving store| DB1[(Turso libSQL<br/>or local SQLite)]
  BE -->|refresh peer| DB2[(SQLite / Turso<br/>non-serving store)]
  BE -->|WDI API v2, source 2| WB[World Bank API]
  BE -->|read-only verification| VERIFY[verifyDatabases CLI]
```

Frontend calculates nothing analytical. Backend owns validation, calculations, storage and refresh. Hosting functions (`frontend/api/*`) only forward an allowlist of routes with a signed, short-lived, method/path-bound client identity (when `API_PROXY_SECRET` is configured) and render public documents; backend limits remain authoritative.

## 2. Analytical request lifecycle

```mermaid
sequenceDiagram
  participant UI as Browser SPA
  participant F as Hosting forwarder (prod) / Vite proxy (dev)
  participant B as Express backend
  participant D as Serving libSQL store
  UI->>F: GET /api/ranking?indicator=...&year=...
  F->>B: signed forward (prod) or proxy (dev)
  B->>B: route allowlist, rate limit, trusted-ingress check
  B->>D: bounded parameterized reads (snapshot/tx where required)
  D-->>B: observations + dataset_state generation
  B->>B: domain transforms, ranking, universe/coverage rules
  B-->>UI: canonical JSON {data, methodology, generation}
  UI->>UI: render only (charts/tables format presentation-only)
```

Public aliases `/api/public/*` reuse the same handlers when `PUBLIC_READ_API_ENABLED=1`. Passive and signed GETs do not trigger ingestion. The existing direct allowlisted GET fallback checks the same TTL and lock guards when the serving cache is due; synchronization belongs to controlled maintenance or refresh.

## 3. World Bank refresh lifecycle

```mermaid
flowchart TD
  T[Startup check / maintenance tick<br/>or POST /api/data/refresh] --> L{Acquire refresh leases<br/>shared Turso first}
  L -->|held| X[409 / defer with persisted retry state]
  L -->|free| D{Admission under leases<br/>newest committed evidence and pending stage}
  D -->|already current| N[No-op, original source clock retained]
  D -->|eligible older peer| Q[Reconcile verified peer evidence<br/>or reconstruct eligible SQLite]
  D -->|validated current stage| Q
  D -->|peer blocked or unavailable| X
  D -->|TTL due / manual / evidenced recovery| S[Acquire shared source:<br/>country metadata + requested indicators,<br/>complete pagination per indicator]
  Q --> C
  S --> V{Vintage guard:<br/>not older than committed floor?}
  V -->|older| R[Recheck once per indicator;<br/>persistent older = reject, both stores]
  V -->|valid| C[Compare staged rows vs each store<br/>in read transactions]
  C --> P1[Publish Turso: atomic delta tx]
  C --> P2[Publish SQLite: atomic delta tx]
  P1 --> M[Per-store run record + dataset_state]
  P2 --> M
```

Source acquisition window is bounded (≥10 minutes or three full retry budgets, whichever is longer); a `Retry-After` beyond the window persists a deferral and releases leases. Failed/incomplete acquisition publishes nothing — the last validated dataset keeps serving.

## 4. Coordinated dual-database refresh

When both stores are configured, eligible and reachable, **one** validated acquisition is shared. There can be three physical stores when local and hosted processes use the same Turso and separate private SQLite files. Compatible validated evidence propagates across that topology through the shared database without acquiring the source again. Each store publishes independently (separate atomic delta transactions, attempt timestamps and generations). All successful publications of one acquisition carry the same validated source-check timestamp and pagination evidence. The shared Turso lease is held through the coordinated operation, with an automatic freshness recheck after acquisition of leases. A failed target can replay its still-current validated stage later or reconcile from a scope-compatible validated peer. If another process has already committed a newer source check, the older stage is discarded under the shared lease. An already-current pair does no publication or full comparison. A divergent Turso primary, incompatible acquisition scope or invalid donor evidence can require a source recovery acquisition with an explicit reason. A newer compatible Turso acquisition can update an older private SQLite even inside that peer’s previous TTL. Production Turso deployments require a verified persistent SQLite directory by default. With `ALLOW_EPHEMERAL_SQLITE_FALLBACK=true` and no declared directory, temporary SQLite is eligible for maintenance while the process runs. Storage eligibility follows configured primary mode and is independent of the currently serving provider.

```mermaid
flowchart LR
  A[Validated source acquisition<br/>or eligible committed peer evidence] --> B[Turso candidate]
  A --> C[SQLite candidate]
  B --> D[Turso atomic delta publish<br/>own run record + generation]
  C --> E[SQLite atomic delta publish<br/>own run record + generation]
  D --> F{Compare fingerprints}
  E --> F
  F -->|identical| G[Synchronized source-check evidence<br/>local generations may differ]
  F -->|differ| H[Reconciliatory check next cycle]
```

## 5. Failover and recovery

Serving selection (`DB_MODE`: explicit wins, else Turso-if-configured else local) is independent of freshness and of maintenance. On primary failure the backend serves from the local fallback where configured/allowed; recovery probes run on the configured cadence, require a continuous confirmation window (`WB_RECOVERY_CONFIRM_MS`) before promotion, and reconcile the recovered store via refresh — never by copying a fallback over a primary because a counter looks larger. Content equivalence is proven by fingerprints/full comparison (`db:verify -- --compare`), not by generation numbers.

```mermaid
flowchart TD
  P[Turso primary serving] -->|failure detected| E{Serving fallback enabled and SQLite validated?}
  E -->|yes| F[Serve local SQLite fallback]
  E -->|no| U[Data service unavailable / degraded]
  F -->|reprobe cadence| H{Continuously healthy<br/>for confirm window?}
  H -->|no / flapping| F
  H -->|yes| R[Promote recovered primary]
  R --> C[Catch-up refresh reconciles<br/>both stores via shared acquisition]
  C --> V[db:verify --compare: identical fingerprints]
```

## 6. Transactional publication

```mermaid
flowchart LR
  A[Staged validated rows] --> B{Read current rows<br/>in transaction}
  B --> C[Exact delta:<br/>changed economic rows upserted;<br/>provenance-only rows stamp-only;<br/>unchanged rows untouched]
  C --> D[Metadata diff: countries/indicators<br/>rewritten only when changed]
  D --> E[Same tx: fetch_run record,<br/>ingest_year_stats (50-row batches),<br/>dataset_state recompute<br/>(content_version +1 only if content changed)]
  E --> F{Commit}
  F -->|ok| G[Generation visible atomically<br/>to all readers]
  F -->|fail| H[Rollback: previous dataset intact]
```

Unchanged complete checks advance the freshness timestamp without changing `content_version` or economic rows. Source-vintage stamps advance separately inside the same transaction; retained observations keep their original economic write timestamps.
