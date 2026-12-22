# Operations Guide

Day-to-day operation of a local or hosted instance. Items marked **[owner approval]** change live data, credentials, or remote state — do not improvise them.

## Normal operation

1. **Daily health:** open Status (serving store, vintage, generation, last success, lock state) or run `npm run db:verify` in `backend/`. Healthy = both configured stores `available: true`, locks free, `paginationVerified: true`, converged `lastSuccessAt` within `CACHE_TTL_HOURS`, and equal vintages across stores.
2. **Automatic TTL:** with `WB_AUTO_REFRESH_ON_STALE=1` the running backend checks on its 60s maintenance cadence and reconciles older peers from eligible validated content where safe, even inside their prior TTL, and acquires the World Bank source once when due or independently required for recovery. A valid shared acquisition supersedes outdated queued decisions and staged retries. Passive or signed page views do not start source checks.
3. **Manual refresh [owner approval for live stores]:** backend running → `npm run refresh:http`. Success prints run id, retrieved/upserted/skipped-unchanged and per-target state (`current` expected). `0 upserts` on an unchanged dataset is a healthy no-op. Exit `2` means a refresh is already running — wait, don’t retry-loop.
4. **Full equivalence check:** `npm run db:verify -- --compare` before releases, after failovers, and after any refresh that reported a non-`current` target. `identical: true` + matching fingerprints is the pass condition; separate local generation numbers are expected. After synchronization check `paginationVerified`, matching `sourceCheckId` and `lastSuccessAt`, and `freshnessStable`. `acquisition.sourceRequests` counts the originating acquisition; `latestRun.sourceRequests` counts HTTP attempts made by this target. New proof records contain the logical acquisition origin and reason. A later `peer` or `sync` completion can carry the same source identity and checked-at time.

## Backups and snapshots

```powershell
cd backend
npm run db:snapshot -- --out <path-to-new-file.db>
```

This is the supported consistent-copy method (`VACUUM INTO` + quick_check). Never copy `.db-wal`/`.db-shm` files manually. Keep snapshots off the public repo (content is public WDI data, but operational files stay private by policy). Turso backups use Turso’s own tooling **[owner approval]**.

## Restart and configuration changes

Edit `.env`, then restart the backend (values load at startup); frontend `VITE_*` changes need a rebuild/redeploy. Safe restart = stop process (clean DB close), start, confirm `/api/health` ready + Status generation unchanged-or-advanced-as-expected. Credential rotation **[owner approval + coordinated change]**: update every consumer together (backend env, frontend-function runtime for `API_PROXY_SECRET`, Turso console for `TURSO_AUTH_TOKEN`, clients holding `REFRESH_ADMIN_TOKEN`), restart/redeploy, then verify health + one authorized refresh. Old tokens are compromised as soon as any copy was published.

## Failure playbooks (summary — details in Troubleshooting)

- **Refresh failed/partial, app still serving old data:** normal protective behaviour. Read latest-run reason in Status/`db:verify`; check World Bank reachability (`audit:live` is read-only) and lock state; retry via `refresh:http` only after the cause clears. Never delete the DB or clear locks manually.
- **Turso unreachable** — fallback serving continues if allowed and a usable SQLite copy passes the existing validation. Recovery probes and reconciliation run automatically within configured cooldowns. A cold restart can erase a temporary peer, leaving the service degraded if Turso is also unreachable. Fix Turso-side cause, then verify with `--compare`.
- **Temporary SQLite** — for the Render Free configuration, check actual availability and freshness per store. `db:verify` reports `persistentSqliteLocationVerified=false` for temporary storage even when healthy. A true value confirms the declared path checks. Verify the actual mounted disk separately by restart-and-check before relying on durability. See the [Deployment Guide](DEPLOYMENT_GUIDE.md#database-configurations).
- **Stale SQLite only:** peer checks run on maintenance; if the serving store is fresh the peer is still checked. An eligible stale or empty SQLite is reconstructed from fresh, validated Turso content where scope and vintage permit. A `peer` run reports zero HTTP requests and the original source-check clock. An authorized `refresh:http` can explicitly perform a new shared acquisition.
- **Vintage/generation mismatch:** expected transiently during dual publication. Judge by `--compare` content equality, not counters.
- **Unexpected source-check advancement within TTL:** record both `db:verify` results and the new acquisition identity, originating request count and reason. Capture Render logs at the exact event, including both SQLite peer and shared Turso run records when available. A healthy peer repair or cold wake preserves the newest compatible acquisition. A deferred incompatible peer does not cause repeated source requests.
- **Missing historical pagination provenance:** compare current content and inspect per-target source evidence with `db:verify -- --compare`. A legacy replay without original acquisition proof may show an unknown source-check time until maintenance reconciles the validated evidence or performs a new, complete acquisition. Never fill in the timestamp or counters manually.
- **Interrupted refresh (process killed):** lock recovery is recorded at boot/next acquire; a remote lock younger than the 30-minute lease is respected (status shows its age/remaining lease) and refresh resumes after expiry — the last committed dataset stays intact and serving throughout. Degraded boots (primary unreachable, no fallback) now re-probe automatically on the maintenance cadence and log recovery; no restart is needed once the primary returns.

## Hosted startup incident procedure (Update 012)

Use when the live site shows a Retry/connecting state after inactivity. Do not redeploy first — the boot log distinguishes the causes:

1. Note the wall-clock time of the first failed load and keep the page open; note whether it recovers by itself (expected within ~2–3 minutes on a free-instance wake: platform spin-up + bounded init + the frontend's 150 s startup window).
2. Render dashboard → service → **Logs**: look for, in order, `listening on port` (liveness), `Turso database reachable …` or `Serving DEGRADED …`, `Database status: ready (initialization Nms)` / `degraded (… initialization Nms)`, `Recovered an abandoned refresh lock` or `Refresh lock held by an earlier run (age …, lease expires in …s)`, and `Cache is stale … automatic refresh started in the background`. Listening-without-status after ~35 s on the default budget means initialization timed out into degraded (check Turso-side health); a `degraded` status line means the primary was unreachable at boot — automatic re-probes then run every minute and log `Database recovery: primary reachable` when healed.
3. Settings→Health Check: leave it as TCP or `/api/health` (200 while starting is correct liveness; never point it at a data route). Check free-instance hours remaining under Billing.
4. Website Status page (or `GET /api/data-status?readOnly=1` on the site origin): record `degraded`, `fresh`/`refreshDue`, `lock` (locked, ageMs, leaseRemainingMs), and the latest run trigger/status. Lock-held with minutes remaining only delays the next refresh — serving is unaffected.

## Monitoring signals worth attention

Repeated `partial`/`failed` runs, `Retry-After` deferrals piling up, vintage regression refusals, failover flip-flopping, or `db:verify` unavailable stores. Each has a Status/run-record explanation — start there, not with restarts.
