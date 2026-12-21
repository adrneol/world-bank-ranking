# Deployment Guide

Supported topology as implemented. Deployment itself is an owner-controlled action — this guide describes configuration, it does not deploy anything.

## Topology

- **Frontend:** Vercel project rooted at `frontend/` (`frontend/vercel.json`: build output `dist`, function includes/rewrites retained). Serverless functions `api/research.js` (forwarding, `maxDuration: 300`), `api/public-documents.js` (renders home/docs/catalog/sitemap documents), `api/location.js`.
- **Backend:** separately hosted Express service reached only via the server-only `BACKEND_API_ORIGIN` (no `/api` suffix) + shared `API_PROXY_SECRET`. Production browser requests always use same-origin `/api` — never put the backend origin in `VITE_*`.
- **Data** — Turso with optional temporary or persistent SQLite fallback, or local SQLite on a persistent disk. Confirm a paid volume is actually mounted and survives a restart before relying on its durability. Temporary SQLite is best-effort storage for a running Turso deployment.

## Environment setup (hosted)

Backend host: production values per [Configuration Guide](../CONFIGURATION_GUIDE.md) — including non-blank `REFRESH_ADMIN_TOKEN`, explicit `CORS_ORIGINS`, Turso pair or persistent SQLite, `PUBLIC_READ_API_ENABLED` as intended (`0` unless public API publication is desired).
Frontend functions runtime: `BACKEND_API_ORIGIN` + identical `API_PROXY_SECRET` (server-only). Missing forwarding config fails closed (503) while human pages still render.
Rebuild/redeploy frontend after build-config/`VITE_*` changes; restart backend/functions after runtime-secret changes.

### Database configurations

For each hosted Turso configuration, supply the existing private `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` settings and the production security settings above.

**Render Free (temporary fallback)**

```dotenv
DB_MODE=turso
ALLOW_LOCAL_DB_FALLBACK=true
ALLOW_EPHEMERAL_SQLITE_FALLBACK=true
SQLITE_PERSISTENT_DIRECTORY=
DATABASE_FILE=data/worldbank.db
```

The eligible peer is initialized by the existing refresh engine. Turso serves normally when reachable. A validated temporary SQLite copy can serve during an outage, but the file may be lost on cold restart or redeploy. If Turso is also unreachable and no valid SQLite copy remains, the service is degraded/unavailable until recovery. With Turso reachable, the startup peer check can reconstruct SQLite even when Turso is fresh, using the existing automatic empty-store setting.

**Render Paid (persistent fallback, actual writable disk mounted at `/var/data`)**

```dotenv
DB_MODE=turso
ALLOW_LOCAL_DB_FALLBACK=true
ALLOW_EPHEMERAL_SQLITE_FALLBACK=false
SQLITE_PERSISTENT_DIRECTORY=/var/data
DATABASE_FILE=/var/data/worldbank.db
```

**Turso-only hosting**

```dotenv
DB_MODE=turso
ALLOW_LOCAL_DB_FALLBACK=false
ALLOW_EPHEMERAL_SQLITE_FALLBACK=false
SQLITE_PERSISTENT_DIRECTORY=
DATABASE_FILE=data/worldbank.db
```

**Local development (existing template)**

```dotenv
DB_MODE=local
ALLOW_LOCAL_DB_FALLBACK=true
ALLOW_EPHEMERAL_SQLITE_FALLBACK=false
SQLITE_PERSISTENT_DIRECTORY=
DATABASE_FILE=data/worldbank.db
```

The temporary-peer option is unnecessary in development. In production it controls storage eligibility, while `ALLOW_LOCAL_DB_FALLBACK` independently controls serving fallback.

## Deployment order and verification

1. Deploy/restart backend first; confirm `/api/health` ready + `db:verify` sane against its stores.
2. Deploy frontend; verify same-origin `/api/capabilities`, docs at `/public-data/`, catalog JSON, one Overview and one Compare request end-to-end, location-based country initialization, and navigation across views.
3. Confirm Status shows the intended serving store/vintage and that no refresh is required as a “smoke test” — **never use a live refresh as a deployment smoke test** **[owner approval for any live write]**.
4. Check disabled-publication behaviour only in an isolated deployment (public aliases 404 cleanly when disabled).

## Rollback

Redeploy previous frontend build + restart previous backend version with its env unchanged; data remains the last committed dataset (failed/partial publishes never replace it). Database rollback = restore a verified snapshot (`db:snapshot` files) by pointing `DATABASE_FILE` at it **[owner approval]** — never copy a fallback over a primary on generation numbers alone; prove content equivalence first.

## Platform limits to plan around

Maintenance/TTL runs only while the backend process executes. On suspendable hosting, stale checks wait for the next execution window (startup check restores eligibility). If continuous scheduling becomes a requirement, choose hosting that guarantees execution — that decision and any cost are the owner’s. Do not add keep-alive traffic or paid schedulers without an owner-approved requirement.

**Cold-start behaviour (Update 012).** Render Free spins down after ~15 minutes idle and takes about a minute to wake. The backend binds its port immediately, completes Turso initialization under an overall `DB_INIT_TIMEOUT_MS` deadline (default 30000 ms; an unresponsive primary degrades within that bound instead of hanging, and degraded mode re-probes automatically on the maintenance cadence), then marks readiness. The frontend bootstrap tolerates transient startup failures for up to 150 s (paced retries) before showing its Retry state, so a normal wake recovers without intervention. Keep the Render health check as TCP or `/api/health` — a 200 with `ready:false` while starting is correct liveness and must not be treated as failure. `DB_INIT_TIMEOUT_MS` is optional on every topology; set it explicitly only when intentionally tuning the boot bound (restart required).
