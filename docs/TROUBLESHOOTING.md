# Troubleshooting

Symptom → likely causes → safe diagnostics → recovery. Prefer read-only checks (`db:verify`, Status, health) before any repair. **Do not** delete databases, clear refresh locks by hand, or repeatedly force ingestion without evidence.

## Backend fails to start

- **Symptoms:** immediate exit with env/DB errors. **Causes:** invalid boolean/integer env; non-canonical `WORLD_BANK_*_INDICATOR`; `DB_MODE=turso` without URL/token; production without `REFRESH_ADMIN_TOKEN`/`CORS_ORIGINS`; hosted SQLite outside declared persistent directory. **Diagnostics:** read the startup error verbatim; check `.env` against [Configuration Guide](../CONFIGURATION_GUIDE.md) (values never printed in tickets). **Fix:** correct config, restart. Escalate if the error persists with a known-good template config.

## Hosted site stuck connecting / Retry after inactivity

- **Expected wake:** free instances spin down after ~15 min idle and take ~1 min to wake; the frontend now tolerates this for up to 150 s automatically. **If it persists past ~3 min:** follow the startup incident procedure in [Operations Guide](OPERATIONS_GUIDE.md#hosted-startup-incident-procedure-update-012) — boot-log status line distinguishes wedged/degraded/ready, and no redeploy is needed for degraded recovery (automatic re-probes log `Database recovery: primary reachable`). A lock held from an interrupted refresh appears in Status with age/remaining lease and only delays refresh, never serving.

## Frontend cannot reach backend / empty pickers

- **Causes:** backend down or wrong port; Vite proxy target (3001) mismatch; stale `frontend/.env` production URL in dev (tracked `.env.development` should override — check it wasn’t deleted/edited); trusted-ingress rejection (below). **Diagnostics:** `GET http://localhost:3001/api/health`; browser Network tab for `/api/years` status. **Fix:** start backend on 3001; reload.

## 403 TRUSTED_INGRESS_REQUIRED / “Use the public website”

- **Cause:** backend has `API_PROXY_SECRET` set but the request arrived unsigned (direct backend calls, mismatched frontend secret, dev without the signed forwarder). **Diagnostics:** confirm both sides share the same secret; in dev ensure frontend `.env` carries it so Vite’s signed loopback forwarder engages; `/api/capabilities` + `/api/health` remain reachable by design. **Fix:** align secrets/restart — never “fix” by blanking the secret in hosted environments **[owner approval]**.

## Port conflicts

- **4632-style `EADDRINUSE` on 3001/5173:** another instance (or a leftover fixture server) holds the port. Find the listener (`Get-NetTCPConnection -LocalPort 3001`), stop only processes you started, retry.

## Turso authentication / connectivity failures

- **Symptoms:** serving falls back or refresh target errors; `db:verify` Turso `available:false`. **Causes:** wrong/rotated token, endpoint typo, Turso outage, network. **Diagnostics:** `db:verify` reason codes; confirm env pairing (URL+token together) without printing values. **Fix:** correct env/restart; recovery probes + reconcile cooldowns handle promotion automatically once healthy. Token rotation is **[owner approval]**.

## SQLite unavailable / fallback surprises

- A missing local file means an empty store (startup ingest per flags). For an unreadable path, check `DATABASE_FILE`. A declared hosted persistent directory must be absolute, writable and contain the DB. For Render Free, explicitly enable temporary SQLite with the blank directory configuration. After a filesystem reset, a reachable Turso can serve while the refresh engine rebuilds the peer. Simultaneous primary outage and loss of SQLite leave the service degraded. Verify paid-disk durability with a restart-and-check. See the [Deployment Guide](DEPLOYMENT_GUIDE.md#database-configurations).

## World Bank API timeout / 502 / slow refresh

- **Expected behaviour:** bounded retries, possible persisted deferral, last valid dataset keeps serving; Status distinguishes failed attempts from successful verification. **Diagnostics:** latest-run timing in Status/`db:verify` (source requests vs preparation vs publication); read-only `npm run audit:live` probe. **Fix:** wait out cooldowns/outage; authorized `refresh:http` retry once healthy. A refresh reporting **0 upserts with locks released is a successful unchanged check**, not a failure.

## Stale database / vintages differ / contents differ

- Run `db:verify` then `--compare`. Differing generations with `identical:true` = healthy. Differing vintages/content = run authorized `refresh:http` (shared acquisition reconciles both stores); if a target stays non-`current`, inspect its reason in run records before retrying. Persistent divergence after a successful refresh = escalate with run ids (do not hand-copy stores).

## Local vs hosted ranks differ

- **Causes:** different datasets/vintages (check Audit vintage + Status generation on both), different eligible denominators by year, or local fixture data. **Diagnostics:** pin same metric/year/country on both; compare Coverage denominators and Audit vintages. Ranks legitimately change across vintages.

## Like-for-like results differ from Observed / entities unavailable

- **Expected** — like-for-like group coverage freezes the required observations, and transformed country ranks use the common mathematically eligible cohort across all ranked intervals. The ranking ledger identifies raw-complete economies whose transforms are unavailable, such as those with a zero growth base. Absolute FX gaps across unverified currency denominations and like-for-like gaps involving published aggregates are unavailable. See [User Guide](USER_GUIDE.md#compare) and [Methodology](ANALYTICAL_METHODOLOGY.md#observed-vs-like-for-like).

## Refresh appears slow

- Long acquisitions are normal when the source retries/deep pagination runs (window ≥10 min by design). Watch Status progress + run timing splits; don’t start duplicates (exit 409/lock). If publication itself stalls, check DB lock contention (is a direct CLI ingest competing with the server?).

## Missing observations / unsupported comparison

- Check Coverage (denominator/availability) and Data (raw years) before assuming a bug. Unsupported basis/metric/entity combos are refused with reasons by design (capability registry) — the Methodology tab shows exactly what is offered per metric.
