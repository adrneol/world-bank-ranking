# Architecture

Logical architecture of the implemented system (no aspirational components). Deployment topology is in [Deployment Guide](DEPLOYMENT_GUIDE.md).

## 1. System overview

```mermaid
flowchart TB
  Browser["Browser SPA"] -->|"same-origin /api"| FE["Frontend<br/>React + Vite"]
  FE -->|"signed allowlist forwarding"| BE["Backend<br/>Express API"]
  BE -->|"serving store"| DB1[("Serving store<br/>Turso or local SQLite")]
  BE -->|"refresh peer"| DB2[("Non-serving store")]
  BE -->|"WDI API v2, source 2"| WB["World Bank API"]
  VERIFY["verifyDatabases CLI"] -->|"reads both stores"| DB1
  VERIFY --> DB2
```

Frontend calculates nothing analytical. Backend owns validation, calculations, storage and refresh. Hosting functions (`frontend/api/*`) only forward an allowlist of routes with a signed, short-lived, method/path-bound client identity (when `API_PROXY_SECRET` is configured) and render public documents; backend limits remain authoritative.

## 2. Analytical request lifecycle

```mermaid
sequenceDiagram
  participant UI as Browser SPA
  participant F as Hosting forwarder / Vite proxy
  participant B as Express backend
  participant D as Serving libSQL store
  UI->>F: GET /api/ranking with indicator and year
  F->>B: signed forward in production, proxy in development
  B->>B: route allowlist, rate limit, trusted-ingress check
  B->>D: bounded parameterized reads, snapshot where required
  D-->>B: observations plus dataset generation
  B->>B: domain transforms, ranking, coverage rules
  B-->>UI: JSON with data, methodology and generation
  UI->>UI: render only, presentation formatting
```

Public aliases `/api/public/*` reuse the same handlers when `PUBLIC_READ_API_ENABLED=1`. Passive and signed GETs do not trigger ingestion. The existing direct allowlisted GET fallback checks the same TTL and lock guards when the serving cache is due; synchronization belongs to controlled maintenance or refresh.

## 3. World Bank refresh lifecycle

```mermaid
flowchart TD
  T["Startup, maintenance tick<br/>or POST /api/data/refresh"] --> L{"Acquire shared leases<br/>Turso first"}
  L -->|"held"| X["409 / defer<br/>persisted retry state"]
  L -->|"free"| D{"Admission under leases<br/>committed evidence + pending stage"}
  D -->|"already current"| N["No-op<br/>source clock retained"]
  D -->|"eligible older peer"| Q["Reconcile peer evidence<br/>or rebuild SQLite"]
  D -->|"validated staged candidate"| Q
  D -->|"peer blocked"| X
  D -->|"TTL due, manual or recovery"| S["Acquire shared source<br/>metadata + indicators<br/>complete pagination"]
  Q --> C["Compare staged rows<br/>per store, read transactions"]
  S --> V{"Vintage guard<br/>not older than floor?"}
  V -->|"older"| R["Recheck once per indicator<br/>persistent older: reject"]
  V -->|"valid"| C
  C --> P1["Publish Turso<br/>atomic delta transaction"]
  C --> P2["Publish SQLite<br/>atomic delta transaction"]
  P1 --> M["Per-store run record<br/>plus dataset_state"]
  P2 --> M
```

Source acquisition window is bounded (≥10 minutes or three full retry budgets, whichever is longer); a `Retry-After` beyond the window persists a deferral and releases leases. Failed/incomplete acquisition publishes nothing — the last validated dataset keeps serving.

## 4. Coordinated dual-database refresh

When both stores are configured, eligible and reachable, **one** validated acquisition is shared. There can be three physical stores when local and hosted processes use the same Turso and separate private SQLite files. Compatible validated evidence propagates across that topology through the shared database without acquiring the source again. Each store publishes independently (separate atomic delta transactions, attempt timestamps and generations). All successful publications of one acquisition carry the same validated source-check timestamp and pagination evidence. The shared Turso lease is held through the coordinated operation, with an automatic freshness recheck after acquisition of leases. A failed target can replay its still-current validated stage later or reconcile from a scope-compatible validated peer. If another process has already committed a newer source check, the older stage is discarded under the shared lease. An already-current pair does no publication or full comparison. A divergent Turso primary, incompatible acquisition scope or invalid donor evidence can require a source recovery acquisition with an explicit reason. A newer compatible Turso acquisition can update an older private SQLite even inside that peer’s previous TTL. Production Turso deployments require a verified persistent SQLite directory by default. With `ALLOW_EPHEMERAL_SQLITE_FALLBACK=true` and no declared directory, temporary SQLite is eligible for maintenance while the process runs. Storage eligibility follows configured primary mode and is independent of the currently serving provider.

```mermaid
flowchart TB
  A["One validated acquisition<br/>or eligible peer evidence"] --> B["Turso candidate"]
  A --> C["SQLite candidate"]
  B --> D["Turso publish<br/>own run record + generation"]
  C --> E["SQLite publish<br/>own run record + generation"]
  D --> F{"Fingerprints identical?"}
  E --> F
  F -->|"identical"| G["Synchronized source-check evidence<br/>generations may differ locally"]
  F -->|"differ"| H["Reconciliatory check<br/>next cycle"]
```

## 5. Failover and recovery

Serving selection (`DB_MODE`: explicit wins, else Turso-if-configured else local) is independent of freshness and of maintenance. On primary failure the backend serves from the local fallback where configured/allowed; recovery probes run on the configured cadence, require a continuous confirmation window (`WB_RECOVERY_CONFIRM_MS`) before promotion, and reconcile the recovered store via refresh — never by copying a fallback over a primary because a counter looks larger. Content equivalence is proven by fingerprints/full comparison (`db:verify -- --compare`), not by generation numbers.

```mermaid
flowchart TD
  P["Turso primary serving"] -->|"failure detected"| E{"Fallback enabled<br/>and SQLite validated?"}
  E -->|"yes"| F["Serve local SQLite fallback"]
  E -->|"no"| U["Degraded / unavailable"]
  F -->|"reprobe cadence"| H{"Healthy continuously<br/>for confirm window?"}
  H -->|"no, flapping"| F
  H -->|"yes"| R["Promote recovered primary"]
  R --> C["Catch-up refresh reconciles<br/>both stores"]
  C --> V["db:verify --compare<br/>identical fingerprints"]
```

## 6. Transactional publication

```mermaid
flowchart TD
  A["Staged validated rows"] --> B{"Read current rows<br/>inside transaction"}
  B --> C["Exact delta<br/>changed rows upserted<br/>provenance-only rows: stamp only<br/>unchanged rows untouched"]
  C --> D["Metadata diff<br/>countries and indicators<br/>rewritten only when changed"]
  D --> E["Same transaction<br/>fetch_run record"]
  E --> F["ingest_year_stats<br/>in 50-row batches"]
  F --> G["dataset_state recompute<br/>content_version +1<br/>only if content changed"]
  G --> H{"Commit"}
  H -->|"ok"| I["Generation visible<br/>atomically to readers"]
  H -->|"fail"| J["Rollback<br/>previous dataset intact"]
```

Unchanged complete checks advance the freshness timestamp without changing `content_version` or economic rows. Source-vintage stamps advance separately inside the same transaction; retained observations keep their original economic write timestamps.
