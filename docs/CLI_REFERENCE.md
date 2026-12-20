# CLI Reference

Every supported command, with working directory, preconditions and side effects. **Safety rule:** commands marked *writes* can publish data — never run them against live stores to “just check”; use the read-only verify path. Exit codes are implemented behaviour, verified from source.

## Start building/running

| Command (cwd) | Purpose | Side effects |
|---|---|---|
| `npm ci` (backend/ or frontend/) | Install exact locked dependencies | Writes `node_modules/` only |
| `npm run dev` (backend/) | Backend with `--watch` on `PORT` (3001) | Reads/writes configured DB; startup/TTL refresh may run per env flags |
| `npm start` (backend/) | Backend without watch (production-style run) | Same as dev |
| `npm run dev` (frontend/) | Vite dev server on 5173; `/api` proxied to `localhost:3001` (signed loopback forwarder when `API_PROXY_SECRET` set) | None (browser-side) |
| `npm run preview` (frontend/) | Serve the production build locally | None |
| `npm run build` (frontend/) | Production build to `frontend/dist` | Writes `dist/` |

## Refresh and ingestion (write-capable)

| Command (cwd) | Args | Preconditions | Writes | Exit codes |
|---|---|---|---|---|
| `npm run refresh:http` (backend/) | `--url <base>` (default `http://localhost:<PORT>`), `--start <year>`, `--end <year>` | **Backend running.** Sends `POST /api/data/refresh` with bearer token from env when configured | Both configured stores via server; World Bank API accessed | `0` success + all targets current · `1` partial/failure/unreachable · `2` refresh already running (409, nothing duplicated) |
| `npm run ingest` (backend/) | `--start <year>`, `--end <year>`, `--force` | **Backend stopped** for direct local-CLI use (running server → use `refresh:http`; DB lock serializes/rejects safely). Without `--force`, refused (exit 2) when Turso is serving or a refresh target. Fetches start−1…end for YoY | Both configured reachable stores (shared acquisition, independent publishes); World Bank accessed | `0` success + synchronized · `1` failure/partial/target not current/lock held · `2` refused (Turso without `--force`) |
| `npm run ingest -- --force` | as above | Explicit remote-write confirmation | As above | As above |

Authorisation: HTTP refresh requires `REFRESH_ADMIN_TOKEN` when configured on the backend (blank = open, local development only). The token is never printed by the CLI.

## Development-only fault injection (HTTP, not CLI tasks)

> These are **not** operator commands. They are local-development HTTP endpoints for rehearsing Turso failover against a disposable instance. Never use them on a production or shared instance.

**Enable:** the routes are registered only when the backend process starts with `ALLOW_DEV_HOOKS=1` (exactly the string `1`) **and** `NODE_ENV` is not `production` (`backend/src/server.js`). Set it in the backend process environment (or its local `.env`), then (re)start the backend — the flag is read when the app is created. A boot warning (`DEV HOOKS ENABLED …`) confirms activation. **Disable:** set `ALLOW_DEV_HOOKS=0` (or remove it) and restart; the routes then return 404. **Production:** even with `ALLOW_DEV_HOOKS=1`, production processes never register these routes (404) — verified by `backend/test/runtimeFailover.test.js`.

**Authentication/trusted ingress:** the handlers themselves perform no token check. The backend’s trusted-ingress gate still applies: when `API_PROXY_SECRET` is configured, unsigned direct calls are rejected (403) before reaching them, and the frontend forwarder’s allowlist does **not** include `/api/dev/*` (404 via the website). Practical local use therefore means a disposable local backend **without** `API_PROXY_SECRET` (blank), on a fixture/copy database — e.g.:

```powershell
# Terminal 1 — disposable local instance (PowerShell, backend/)
$env:ALLOW_DEV_HOOKS = "1"
$env:NODE_ENV = "development"
$env:API_PROXY_SECRET = ""
$env:DB_MODE = "turso"   # primary must be a healthy Turso handle to arm
npm run dev
```

| Endpoint | Method | Payload | Success | Errors |
|---|---|---|---|---|
| `/api/dev/db-state` | GET | — | `{policyMode, active, label, armed}` | 404 when hooks disabled/production |
| `/api/dev/db-fail-primary` | POST | none (body ignored; send `{}` if your client requires one) | `{armed: true}` — every statement on the live Turso handle now throws a transport-class 503 | 409 `DEV_ALREADY_ARMED`; 409 `DEV_NOT_PRIMARY` (active handle is not a healthy Turso primary) |
| `/api/dev/db-heal-primary` | POST | none | `{healed: true}` — original handle methods restored (recovery policy then promotes back on its own; healing does not switch handles) | 409 `DEV_NOT_ARMED` |

**Rehearsal sequence (PowerShell):**

```powershell
$base = "http://localhost:3001"
Invoke-RestMethod "$base/api/dev/db-state"                 # confirm policyMode/active + armed=false
Invoke-RestMethod -Method Post "$base/api/dev/db-fail-primary" -ContentType "application/json" -Body "{}"
Invoke-RestMethod -Method Post "$base/api/dev/db-heal-primary" -ContentType "application/json" -Body "{}"  # always heal afterwards
Invoke-RestMethod "$base/api/dev/db-state"                 # armed=false again
```

While armed, analytical requests fail over to the local SQLite fallback through the normal middleware (the harness test asserts `/api/years` still returns 200 from fallback with `isFallback=true`). After healing, leave `ALLOW_DEV_HOOKS` unset/`0` and restart to remove the routes entirely. Never arm against a primary serving real users.

## Database verification, snapshots, audits

| Command (cwd) | Args | Side effects | Exit codes |
|---|---|---|---|
| `npm run db:verify` (backend/) | — | **Read-only.** Never initializes or refreshes. Prints JSON per store: configured/available, observations, vintage, generations, lock, latest run | `1` any configured store unavailable/timeout/verifier failure |
| `npm run db:verify -- --compare` | `--compare` | Read-only full equivalence: identical flags, 0 differing observations/vintages/metadata, stable state during scan (20s state reads, 300s compare bound) | `2` unless `verified && identical`; `1` as above |
| `npm run db:snapshot -- --out <new-file>` (backend/) | `--out` required; destination must not exist, parent must exist | Writes one new consistent SQLite file (`VACUUM INTO` + `quick_check`). Never copies live WAL files by hand | `1` on any failure |
| `npm run audit:live` (backend/) | `--years 2004,2014,…`, `--neighbors <0–50>` | Reads live World Bank API only (no DB writes); India rank audit vs dated expectations (differences reported, exit stays 0) | `1` fetch/audit failure |
| `npm run snapshot:create` (backend/) | `--start`, `--end`, `--out` (+ env `SNAPSHOT_*`) | Writes a versioned test-fixture JSON (default `backend/test/fixtures/wb-snapshot.json`); World Bank accessed; no historical ranks stored | `1` failure |

## Tests, lint, benchmarks, browser validation

| Command (cwd) | Purpose / safety |
|---|---|
| `npm test` (backend/) | `node --test` over `test/**/*.test.js` with `test/isolation.js` preload: disposable DBs, stubbed World Bank, credentials cleared. **Never run against production credentials** |
| `npm test` (frontend/) | Vitest (`vitest run`). Optional flags pass through, e.g. `npm test -- --pool=threads --maxWorkers=2` |
| `npm run lint` (frontend/) | `oxlint` (warnings shown; exit reflects errors) |
| `npm audit` (either) | Dependency audit against lockfiles; informational for release review |
| `node bench/run.js [--source <dir>] [--years 22\|66]` (backend/) | Deterministic local benchmark (in-memory/disposable; never loads `.env` or real DBs) |
| `node bench/storage.js [--source <dir>]` (backend/) | Disposable file/index/recovery proofs in temp dirs |
| `node bench/refresh.js [--source <dir>]` (backend/) | End-to-end refresh-amplification benchmark vs synthetic stub WDI HTTP |
| `python frontend/test/chart_browser.py [--screenshots <dir>] [--width …] [--workspace …] [--theme light\|dark] [--baseline-url …]` (repo root) | Builds app vs disposable fixture; checks six chart workspaces × 8 widths × both themes (Playwright/Chromium required) |
| `python frontend/test/refinement_browser.py --snapshot <disposable-backup> --phase <before\|after> --output <dir> [--width] [--theme] [--case]` (repo root) | Movement/Compare refinement scenarios on a loopback fixture copy; live refresh disabled |
| `node backend/test/helpers/refinementSnapshotAudit.mjs <disposable-backup>` (repo root) | Independently reconciles reported ratios/peers vs raw observations in the supplied backup |

## Quick reference by goal

| Goal | Command |
|---|---|
| Start the project | backend `npm run dev` + frontend `npm run dev` (two terminals) |
| Refresh both databases | backend running → `npm run refresh:http` (or Status “Refresh now” as administrator) |
| Check freshness (both stores) | `npm run db:verify` |
| Prove exact equivalence | `npm run db:verify -- --compare` |
| Backup local SQLite consistently | `npm run db:snapshot -- --out <new-file>` |
| Run tests | backend `npm test`; frontend `npm test` |
| Build for deployment | frontend `npm run build` |
| Investigate failed refresh | Status view + `db:verify` latest-run fields; then [Troubleshooting](TROUBLESHOOTING.md) |
| Recover stale DB | Authorized `refresh:http` (or TTL after fixing cause); never delete DBs/locks blindly |
