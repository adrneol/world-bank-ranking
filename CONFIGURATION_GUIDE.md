# Configuration Guide

This is the authoritative environment-variable reference for the World Bank Economic Research Platform. It is kept at the repository root (the backend test suite asserts that every active template key is documented here); the [documentation index](docs/README.md) links to it instead of duplicating it.

**How to read the tables.** *Template default* is the value in `backend/.env.example` / `frontend/.env.example`. *Code default* is used when the variable is unset/blank. “Restart” means the backend must restart (values are read at startup in `backend/src/config.js`); “Rebuild” means the frontend must be rebuilt (`VITE_*` values are baked in at build time). Never commit active `.env` files or place secrets in any `VITE_*` variable — all `VITE_*` values are public.

## Backend — server and data stores

| Variable | Purpose | Template default | Code default | Required? | Sensitive? | Apply |
|---|---|---|---|---|---|---|
| `PORT` | Backend listen port | `3001` | `3001` | No | No | Restart |
| `DB_MODE` | Serving-store selection: `local`, `turso`, or empty = automatic (Turso when configured, else local) | `local` | empty (automatic) | No | No | Restart |
| `DATABASE_FILE` | SQLite file (relative paths resolve against `backend/`) | `data/worldbank.db` | `data/worldbank.db` | No | No (path) | Restart |
| `TURSO_DATABASE_URL` | Turso/libSQL endpoint; also enables Turso as a refresh target. Treat the endpoint as private infrastructure | *(blank)* | *(blank = unconfigured)* | Only for Turso | **Yes — private endpoint** | Restart |
| `TURSO_AUTH_TOKEN` | Turso authentication token | *(blank)* | *(blank)* | Only for Turso | **Yes — secret** | Restart |
| `ALLOW_LOCAL_DB_FALLBACK` | Permit serving from local SQLite when the Turso primary is unavailable | `true` | `true` | No | No | Restart |
| `ALLOW_EPHEMERAL_SQLITE_FALLBACK` | Permit maintenance of temporary SQLite in production when Turso is the configured primary and no persistent directory is declared. Serving still requires `ALLOW_LOCAL_DB_FALLBACK` | `false` | `false` | No | No | Restart |
| `DB_INIT_TIMEOUT_MS` | Overall deadline (ms) for the pre-readiness Turso initialization sequence at boot and for degraded-mode re-probes. Remote requests abort at the fetch layer when the budget expires; healthy inits take seconds. Must be > 0 (invalid values fail startup) | `30000` | `30000` | No | No | Restart |
| `SQLITE_PERSISTENT_DIRECTORY` | Absolute hosted persistent-disk mount. `DATABASE_FILE` must be inside a writable declared directory. Confirm the volume is actually mounted | *(blank)* | *(blank)* | For persistent hosted SQLite | No | Restart |

Invalid `DB_MODE` values fail startup. Serving mode is independent of freshness. All configured, eligible and reachable stores are maintained on refresh regardless of which one serves reads. See [Database and Refresh](docs/DATABASE_AND_REFRESH.md).

`ALLOW_EPHEMERAL_SQLITE_FALLBACK` accepts `true`/`false`, `1`/`0`, `yes`/`no`, and `on`/`off` (case-insensitive, blank/unset defaults to false). Production SQLite requires a verified persistent location by default. With the temporary-peer option enabled and `SQLITE_PERSISTENT_DIRECTORY` blank, a Turso-configured backend can maintain SQLite on its temporary filesystem. A declared invalid directory still fails the storage guard. Local development and production `DB_MODE=local` retain their existing storage requirements. See [Deployment Guide](docs/DEPLOYMENT_GUIDE.md) for exact configurations and restart limitations.

## Backend — World Bank source and freshness

The World Bank Indicators API requires **no API key** (there is intentionally no API-key variable).

| Variable | Purpose | Template default | Code default | Notes |
|---|---|---|---|---|
| `WORLD_BANK_API_BASE_URL` | Indicators API v2 base URL | `https://api.worldbank.org/v2` | same | Trailing slashes trimmed |
| `INGEST_START_YEAR` | First requested ingest year (one extra year is fetched for YoY) | `1960` | `1960` | Historical ranges matter: WDI revises old data |
| `INGEST_END_YEAR` | Last requested ingest year; `auto`/blank/unset = current UTC year resolved at each refresh | `auto` | `auto` | A numeric year is a deliberate cap |
| `CACHE_TTL_HOURS` | Freshness TTL in hours; expiry makes a store refresh-eligible at the next maintenance check | `24` | `24` | Must be > 0. Eligibility ≠ execution at an exact time |
| `WB_AUTO_INGEST_ON_EMPTY` | Ingest at startup when the serving store has no data | `1` | `true` | Boolean syntax below |
| `WB_AUTO_REFRESH_ON_STALE` | Server-owned maintenance cadence for TTL refresh | `1` | `true` | Off = manual refresh only |
| `WB_PER_PAGE` | World Bank pagination page size | `20000` | `20000` | Completeness is validated regardless |
| `WB_MAX_RETRIES` | Source-request retry budget | `5` | `5` | Bounded; acquisition window logic applies |
| `WB_RETRY_BASE_MS` | Retry backoff base (exponential + jitter, capped) | `500` | `500` | Milliseconds |
| `WB_TIMEOUT_MS` | Per-request source timeout | `30000` | `30000` | Milliseconds |

Boolean variables accept `1/true/yes/on` and `0/false/no/off` (case-insensitive); anything else fails startup.

## Backend — canonical indicator codes (immutable in production)

Each key names the World Bank series for one metric. **Production always uses the canonical code below**: setting any of these to a different value fails startup loudly. Overrides exist only for tests (`NODE_ENV=test` **and** `WB_ALLOW_TEST_INDICATOR_OVERRIDES=1`, see code-only variables). See [Analytical Methodology](docs/ANALYTICAL_METHODOLOGY.md) for units and meaning.

| Variable | Canonical code |
|---|---|
| `WORLD_BANK_NOMINAL_CURRENT_INDICATOR` | `NY.GDP.PCAP.CD` |
| `WORLD_BANK_NOMINAL_CONSTANT_INDICATOR` | `NY.GDP.PCAP.KD` |
| `WORLD_BANK_PPP_CURRENT_INDICATOR` | `NY.GDP.PCAP.PP.CD` |
| `WORLD_BANK_PPP_CONSTANT_INDICATOR` | `NY.GDP.PCAP.PP.KD` |
| `WORLD_BANK_TOTAL_CURRENT_INDICATOR` | `NY.GDP.MKTP.CD` |
| `WORLD_BANK_TOTAL_CONSTANT_INDICATOR` | `NY.GDP.MKTP.KD` |
| `WORLD_BANK_TOTAL_PPP_CURRENT_INDICATOR` | `NY.GDP.MKTP.PP.CD` |
| `WORLD_BANK_TOTAL_PPP_CONSTANT_INDICATOR` | `NY.GDP.MKTP.PP.KD` |
| `WORLD_BANK_INFLATION_CPI_INDICATOR` | `FP.CPI.TOTL.ZG` |
| `WORLD_BANK_INFLATION_CPI_INDEX_INDICATOR` | `FP.CPI.TOTL` |
| `WORLD_BANK_INFLATION_DEFLATOR_INDICATOR` | `NY.GDP.DEFL.KD.ZG` |
| `WORLD_BANK_EXPORTS_CURRENT_INDICATOR` | `NE.EXP.GNFS.CD` |
| `WORLD_BANK_IMPORTS_CURRENT_INDICATOR` | `NE.IMP.GNFS.CD` |
| `WORLD_BANK_FDI_INFLOWS_INDICATOR` | `BX.KLT.DINV.CD.WD` |
| `WORLD_BANK_FDI_INFLOWS_PCT_GDP_INDICATOR` | `BX.KLT.DINV.WD.GD.ZS` |
| `WORLD_BANK_FX_OFFICIAL_INDICATOR` | `PA.NUS.FCRF` |
| `WORLD_BANK_CURRENT_ACCOUNT_INDICATOR` | `BN.CAB.XOKA.CD` |
| `WORLD_BANK_RESERVES_EX_GOLD_INDICATOR` | `FI.RES.XGLD.CD` |
| `WORLD_BANK_REMITTANCES_RECEIVED_INDICATOR` | `BX.TRF.PWKR.CD.DT` |
| `WORLD_BANK_POPULATION_TOTAL_INDICATOR` | `SP.POP.TOTL` |

## Backend — failover and recovery (milliseconds)

| Variable | Purpose | Template default | Code default |
|---|---|---|---|
| `WB_FAILOVER_COOLDOWN_MS` | Cooldown after failover before retrying the primary | `300000` | `300000` |
| `WB_RECOVERY_REPROBE_MS` | Interval between Turso recovery probes while degraded | `60000` | `900000` (15 min) — **template and code defaults differ; the template value wins when copied to `.env`** |
| `WB_RECOVERY_CONFIRM_MS` | Continuous-health window required before promoting a recovered primary | `60000` | `60000` |
| `WB_RECOVERY_PROBE_TIMEOUT_MS` | Timeout for a single recovery probe | `10000` | `10000` |
| `WB_RECOVERY_RECONCILE_COOLDOWN_MS` | Minimum interval between Turso catch-up refresh attempts | `1800000` | `1800000` |

## Backend — analysis defaults and geolocation

| Variable | Purpose | Template default | Code default |
|---|---|---|---|
| `DEFAULT_START_YEAR` | Default analysis start-year preset (not an ingest cap) | `2000` | `2000` |
| `DEFAULT_END_YEAR` | Default analysis end-year preset (not an ingest cap) | `2025` | `2025` |
| `RANK_NEIGHBORS_DEFAULT` | Default neighbour-window size in rank/YoY verification | `5` | `5` |
| `GEO_PROVIDER_URL` | Geolocation provider template (`{ip}` substituted) | `https://ipwho.is/{ip}?fields=country_code` | same |
| `GEO_TIMEOUT_MS` | Geolocation request timeout | `3000` | `3000` |

## Backend — access control and publication

| Variable | Purpose | Template default | Code default | Notes |
|---|---|---|---|---|
| `REFRESH_ADMIN_TOKEN` | Bearer token for `POST /api/data/refresh` | *(blank)* | *(blank)* | **Secret.** Required in production; blank = refresh endpoint open (local development only). Never logged/sent to clients |
| `CORS_ORIGINS` | Comma-separated allowed CORS origins | *(blank)* | *(blank)* | **Required explicitly in production.** Blank in development allows local origins |
| `REFRESH_RATE_LIMIT_MAX` | Max refresh requests per window per identity | `10` | `10` | |
| `REFRESH_RATE_LIMIT_WINDOW_MS` | Refresh rate-limit window | `60000` | `60000` | Milliseconds |
| `PUBLIC_READ_API_ENABLED` | Enables `/api/public/*` aliases only when exactly `1` | `0` | disabled | Disabled → 404. Human routes unaffected |
| `API_PROXY_SECRET` | Shared secret signing forwarded client identity from the hosting functions | *(blank)* | *(blank)* | **Secret.** When set, unsigned analytical ingress is denied (403). Must match the frontend runtime value |

## Backend — development hooks

| Variable | Purpose | Template default | Code default |
|---|---|---|---|
| `ALLOW_DEV_HOOKS` | Enables development-only fault-injection routes (`GET /api/dev/db-state`, `POST /api/dev/db-fail-primary`, `POST /api/dev/db-heal-primary`) only when exactly `1` **and** `NODE_ENV` is not `production`; read at app creation (restart required). Usage, auth caveats and recovery steps: [CLI Reference — Development-only fault injection](docs/CLI_REFERENCE.md#development-only-fault-injection-http-not-cli-tasks) | `0` | disabled. In production these routes do not exist (404) even when set to `1` |

## Frontend — runtime and build

| Variable | Purpose | Template default | Sensitive? | Apply |
|---|---|---|---|---|
| `BACKEND_API_ORIGIN` | Server-only upstream backend origin (no `/api` suffix) used by hosting functions | *(blank)* | **Yes — private endpoint; server-only, never `VITE_`** | Frontend-function runtime (redeploy/restart functions) |
| `API_PROXY_SECRET` | Must match backend value; signs forwarded identity | *(blank)* | **Yes — secret, server-only** | Frontend-function runtime |
| `VITE_API_BASE_URL` | **Development-only** browser API base override. Production builds always use same-origin `/api`. `frontend/.env.development` (tracked, blank) takes precedence in dev so local dev always calls relative `/api` | *(blank)* | No, but never put secrets/hosts production needs hidden here | Rebuild (dev: restart `vite`) |

Missing production forwarding settings fail closed (503); human pages remain usable.

### Public About-page metadata (all optional, build-time, public)

| Variable | Purpose |
|---|---|
| `VITE_SITE_AUTHOR_NAME` | Displayed author name |
| `VITE_SITE_AUTHOR_ROLE` | Displayed author role |
| `VITE_SITE_LAST_UPDATED_YEAR` | Site “last updated” year label |
| `VITE_SITE_LAST_UPDATED_MONTH` | Site “last updated” month label (validated) |
| `VITE_SITE_LAST_UPDATED_DAY` | Site “last updated” day label (validated against year/month) |
| `VITE_SITE_DATA_YEAR` | Data-vintage year label |
| `VITE_SITE_DATA_MONTH` | Data-vintage month label |
| `VITE_SITE_SOURCE_NAME` | Source display name (template default `World Bank WDI`) |
| `VITE_SITE_CONTACT_EMAIL` | Contact email (validated format; blank hides it) |

These labels are display metadata only — site update date, source vintage (`wb_last_updated`) and observation years are three different things. Never edit them to imply freshness that has not been verified (check the Status view / `db:verify` instead).

## Code-only and hosting variables (not in templates)

| Variable | Purpose |
|---|---|
| `NODE_ENV` | `production` enables production guards (token/CORS requirements, dev hooks off, persistent-SQLite checks); `test` enables test isolation |
| `NODE_TEST_CONTEXT` | Set by Node's test runner; suppresses `.env` loading in tests |
| `WB_ALLOW_TEST_INDICATOR_OVERRIDES` | Allows indicator-code overrides only together with `NODE_ENV=test` (value `1`) |
| `WB_READ_RETRY_DELAY_MS` | Test-only override of the libSQL read-retry delay |
| `WB_REFRESH_RETRY_DISABLED` | Test-only: disables persisted refresh-retry behaviour in fixtures |
| `WB_REFRESH_TRANSPORT_RETRY_DELAYS_MS` | Test-only: comma-separated transport-retry delays |
| `SNAPSHOT_START_YEAR` / `SNAPSHOT_END_YEAR` / `SNAPSHOT_OUT` | Defaults for `npm run snapshot:create` (fixture generation) |
| `VERCEL` | Hosting-provided; frontend location logic detects the Vercel runtime |
| `VERCEL_PROJECT_PRODUCTION_URL` | Hosting-provided production hostname used for public-document origins |

## Common configuration mistakes

- Setting a non-canonical `WORLD_BANK_*_INDICATOR` in production → startup refusal by design.
- Putting `BACKEND_API_ORIGIN` or any secret in a `VITE_*` variable → published to every browser. Keep them server-only.
- Mismatched `API_PROXY_SECRET` between frontend functions and backend → 403 `TRUSTED_INGRESS_REQUIRED` on analytical routes.
- `DB_MODE=turso` without URL/token → startup failure. Empty Turso URL + `DB_MODE=local` is the standalone local setup; a CLI ingest that would touch Turso requires `--force`.
- Declaring `SQLITE_PERSISTENT_DIRECTORY` without an actually-mounted writable volume → the declaration alone proves nothing; verify persistence by restart (see Operations Guide).
- Changing `CACHE_TTL_HOURS`/`WB_AUTO_*` expecting immediate effect mid-flight: values load at startup; TTL expiry is checked on the maintenance cadence, not at an exact wall-clock instant.
