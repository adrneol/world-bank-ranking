# Getting Started

Run the application locally on Windows (PowerShell) or any OS with Node.js. Local development uses SQLite only by default — no Turso account, API keys, or other services are required.

## Requirements

- **Node.js 22.12 or newer for the complete application** (backend + frontend), and npm. Check with `node --version`. The backend alone requires only `>=22.5.0` (`backend/package.json` engines), but the frontend's Vite dependency declares `^20.19.0 || >=22.12.0` (`frontend/package-lock.json`), so the full-project minimum on the Node.js 22+ line is **22.12** — matching the root README. Verification used Node 24.
- Network access to `api.worldbank.org` is needed only for ingestion/refresh — not for tests (fixture-based) or for browsing an already-populated local database.

## 1. Clone and install

```powershell
git clone https://github.com/adrneol/world-bank-ranking.git
cd world-bank-ranking\backend
npm ci
cd ..\frontend
npm ci
```

Use `npm ci` (lockfiles are committed) rather than `npm install` for reproducible installs.

## 2. Configure environments

```powershell
cd backend
if (!(Test-Path .env)) { Copy-Item .env.example .env }
cd ..\frontend
if (!(Test-Path .env)) { Copy-Item .env.example .env }
```

Defaults are safe for local development: backend `DB_MODE=local`, `DATABASE_FILE=data/worldbank.db`, empty Turso values, `PUBLIC_READ_API_ENABLED=0`. Edit values only per the [Configuration Guide](../CONFIGURATION_GUIDE.md). **Never commit `.env` files.** For Turso (optional), set server-only `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN` in `backend/.env` and consider `DB_MODE=turso`; leave both blank for standalone local work.

## 3. Database initialization and first run

No separate migration step: backend startup initializes the schema (`backend/src/db/schema.sql` via `initDatabase`). On an empty database, startup ingestion runs when `WB_AUTO_INGEST_ON_EMPTY=1` (template default) — this fetches 1960…current year for all 20 indicators from the World Bank and can take a while. To start faster against an existing database, keep your populated `backend/data/worldbank.db`; to skip startup ingest entirely, set `WB_AUTO_INGEST_ON_EMPTY=0` (empty app serves loading/empty states until you ingest).

## 4. Start the app (two terminals)

```powershell
# Terminal 1 — backend (port 3001)
cd backend
npm run dev        # node --watch src/server.js;  npm start = production-style run without watch

# Terminal 2 — frontend (port 5173)
cd frontend
npm run dev        # vite; proxies /api to http://localhost:3001
```

Open <http://localhost:5173>. The frontend’s tracked `frontend/.env.development` forces relative `/api` in development, so the Vite proxy is always used locally even if a stale `frontend/.env` contains a production URL. `VITE_API_BASE_URL` is a development-only override; production browser builds always use same-origin `/api`.

## 5. Verify first run

```powershell
# Backend health (PowerShell)
(Invoke-WebRequest -UseBasicParsing http://localhost:3001/api/health).Content
```

Expect `status: ok`, `database: ok`, `ready: true`. In the browser: Home loads, and Overview/Data/Rank show data once ingestion has published (or immediately with a populated DB). If the country picker is empty, the backend is unreachable — see [Troubleshooting](TROUBLESHOOTING.md).

## 6. Refresh data on demand

While the backend runs (preferred — one process owns refreshes):

```powershell
cd backend
npm run refresh:http
```

Direct CLI ingestion (`npm run ingest`) is for when the backend is **stopped**. Details and exit codes: [CLI Reference](CLI_REFERENCE.md). Check both stores any time with `npm run db:verify` (read-only).

## 7. Stop

`Ctrl+C` in each terminal. Backend shutdown closes the DB cleanly. No other cleanup is needed; local data persists in `backend/data/worldbank.db`.

## Production is different

Local `npm run dev` is not production. Hosted deployment (separate backend origin, Vercel frontend functions, trusted-ingress secret, production guards) is covered in [Deployment Guide](DEPLOYMENT_GUIDE.md) — do not apply production secrets to a local checkout, and never point tests at live databases.
