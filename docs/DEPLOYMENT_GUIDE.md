# Deployment Guide

Supported topology as implemented. Deployment itself is an owner-controlled action — this guide describes configuration, it does not deploy anything.

## Topology

- **Frontend:** Vercel project rooted at `frontend/` (`frontend/vercel.json`: build output `dist`, function includes/rewrites retained). Serverless functions `api/research.js` (forwarding, `maxDuration: 300`), `api/public-documents.js` (renders home/docs/catalog/sitemap documents), `api/location.js`.
- **Backend:** separately hosted Express service reached only via the server-only `BACKEND_API_ORIGIN` (no `/api` suffix) + shared `API_PROXY_SECRET`. Production browser requests always use same-origin `/api` — never put the backend origin in `VITE_*`.
- **Data:** Turso (primary-capable) and/or hosted SQLite. Hosted SQLite requires a **real** persistent writable volume: set `SQLITE_PERSISTENT_DIRECTORY` to its absolute mount and `DATABASE_FILE` inside it; the server verifies the declared location. *Caveat carried from verification history: declaration ≠ proof — confirm persistence by restart-and-check before trusting hosted SQLite durability. Do not add keep-alive traffic or paid schedulers without an owner-approved requirement.*

## Environment setup (hosted)

Backend host: production values per [Configuration Guide](../CONFIGURATION_GUIDE.md) — including non-blank `REFRESH_ADMIN_TOKEN`, explicit `CORS_ORIGINS`, Turso pair or persistent SQLite, `PUBLIC_READ_API_ENABLED` as intended (`0` unless public API publication is desired).
Frontend functions runtime: `BACKEND_API_ORIGIN` + identical `API_PROXY_SECRET` (server-only). Missing forwarding config fails closed (503) while human pages still render.
Rebuild/redeploy frontend after build-config/`VITE_*` changes; restart backend/functions after runtime-secret changes.

## Deployment order and verification

1. Deploy/restart backend first; confirm `/api/health` ready + `db:verify` sane against its stores.
2. Deploy frontend; verify same-origin `/api/capabilities`, docs at `/public-data/`, catalog JSON, one Overview and one Compare request end-to-end, location-based country initialization, and navigation across views.
3. Confirm Status shows the intended serving store/vintage and that no refresh is required as a “smoke test” — **never use a live refresh as a deployment smoke test** **[owner approval for any live write]**.
4. Check disabled-publication behaviour only in an isolated deployment (public aliases 404 cleanly when disabled).

## Rollback

Redeploy previous frontend build + restart previous backend version with its env unchanged; data remains the last committed dataset (failed/partial publishes never replace it). Database rollback = restore a verified snapshot (`db:snapshot` files) by pointing `DATABASE_FILE` at it **[owner approval]** — never copy a fallback over a primary on generation numbers alone; prove content equivalence first.

## Platform limits to plan around

Maintenance/TTL runs only while the backend process executes. On suspendable hosting, stale checks wait for the next execution window (startup check restores eligibility). If continuous scheduling becomes a requirement, choose hosting that guarantees execution — that decision and any cost are the owner’s.
