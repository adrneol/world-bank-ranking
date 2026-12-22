/**
 * INGESTION PIPELINE — FETCH → VALIDATE → ATOMIC PUBLISH.
 *
 * Flow (Phase 8O):
 *   World Bank API  ->  STAGED country metadata (memory only, tiny)
 *                   ->  eligible universe, validated in memory
 *                   ->  PER INDICATOR, with NO transaction open:
 *                        fetch series -> validate -> O10 compare ->
 *                        unchanged: release rows immediately
 *                        changed: spill staged rows to a temp staging file,
 *                                 release rows immediately
 *                   ->  SHORT publish transaction (DB writes only, no network):
 *                        replay each spilled indicator -> COMMIT once
 *
 * Peak memory is one indicator, not all twenty (changed payloads rest on
 * local disk, never in JS heaps together). A failure anywhere publishes
 * nothing: acquisition writes nothing to live tables at all, and the short
 * publish transaction rolls back as one unit. Failed/partial attempts are
 * recorded as audit history outside the transaction, exactly as before. The
 * previous dataset stays exactly as it was, and only audit rows
 * (fetch_runs, ingest_year_stats) record the attempt.
 *
 * Why the split (Phase 8O root cause): the pre-8O pipeline held ONE
 * Turso/Hrana interactive transaction open across all twenty World Bank
 * fetches (tens of seconds of network idle between DB statements). Turso
 * invalidates such long-idle server-side statement/transaction state
 * (`stored sql reference is invalid`, `TRANSACTION_CLOSED`) while local
 * SQLite tolerates it. The publish transaction below therefore performs
 * zero network I/O: it opens, writes, and commits in one short DB-only
 * sequence. See the Phase 8O report for the full proof.
 *
 * Key behaviours:
 *   - fetches `startYear - 1` through `endYear`, so the FIRST selected year can
 *     still have a YoY value computed from its predecessor
 *   - applies the universe rule from domain/universe.js to every observation;
 *     official coded aggregates are stored separately from ranked economies
 *   - never converts null to 0: null observations are counted and skipped
 *   - records one fetch_runs row per run with full audit metadata, including the
 *     eligible/aggregate universe snapshot and the per-year counters
 *   - guarded by TWO locks so two refreshes cannot overlap: a fast in-memory
 *     flag for the common same-process case, and a SQLite-backed mutex
 *     (refresh_locks row id = 1) that is atomic across processes. Both are
 *     released in a `finally`, so a failure while STARTING a run (for example
 *     a database error inside startFetchRun) can never leave them stuck. A
 *     stale SQLite lock (crash between acquire and release) is recovered
 *     explicitly via recoverRefreshLock(), called on server boot.
 *
 * Audit counters - each name has exactly ONE meaning, no conflated totals:
 *   rowsRetrieved          every row RECEIVED from the API for the series
 *   rowsWithValue          rows that carried a usable number
 *   rowsUpserted           rows written to observations
 *   rowsNullSkipped        rows with a missing value
 *   rowsNonFiniteSkipped   rows whose value was not a finite number
 *   rowsInvalidYear        rows without a usable year
 *   rowsBlankIso3Skipped   rows with a blank ISO3 (income-group aggregates)
 *   rowsAggregateExcluded  rows whose ISO3 is a metadata entity flagged aggregate
 *   rowsUnknownCountry     rows whose ISO3 is absent from the metadata entirely
 */

import { METRICS, PRODUCTION_METRIC_KEYS, config, isProductionMetric } from '../config.js';
import { getDb } from '../db/index.js';
import { observationDelta } from './observationDelta.js';
import { isTransportError, isLockContentionError, queryAll } from '../db/driver.js';
import { runIntegrityChecks, runCheapIntegrityChecks, runMetadataIntegrityChecks } from '../services/integrity.js';
import { verifiedGenerationChecks } from '../services/maintenance.js';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/** Local sleep (driver keeps its own private copy for read retries). */
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Inline transport-retry delays between refresh attempts (Phase 8D, bounded
 * by Phase 8E audit below).
 * Override in tests with WB_REFRESH_TRANSPORT_RETRY_DELAYS_MS="10,20";
 * "off"/"none"/"disabled" disables inline retries (explicit ladder only).
 *
 * BOUNDED RETRY HIERARCHY (Phase 8E, exact maximums):
 *   1. World Bank HTTP per request: WB_MAX_RETRIES (default 5) inside
 *      wb/client.js getWithRetry — per-request only, never a full refresh.
 *   2. Turso/libSQL idempotent SELECT: exactly 1 retry in driver.js
 *      withReadRetry (queryAll/queryGet only; writes/transactions never).
 *   3. Refresh-level transport retry (this file): at most
 *      refreshTransportRetryDelays().length inline retries, i.e. at most
 *      delays.length + 1 complete refresh attempts per refreshData() call
 *      (default 2 delays → max 3 attempts). Each attempt is a full fresh
 *      refresh from the beginning (O10 re-evaluated, new O7 transaction);
 *      a broken transaction object is NEVER resumed or continued.
 *   4. Background TTL retry ladder: REFRESH_RETRY_DELAYS_MS rungs
 *      (default 4: 5m/15m/30m/60m), single-flight, in-process, automatic
 *      triggers only — fires once per failed refreshData() call, so there is
 *      NO multiplication: worst case per TTL trigger = (delays8D + 1) ×
 *      (ladder rungs until success, capped by process lifetime/boot check).
 *      Manual/script callers never schedule the ladder.
 *
 * CLIENT REUSE (Phase 8E): @libsql/client Turso handles are stateless
 * HTTPS clients; a transport failure fails the in-flight statement/transaction
 * (which is rolled back and discarded by driver.js transaction()), never the
 * shared handle. The shared handle from getDb() is therefore reused across
 * inline attempts WITHOUT close/reconnect — closeDb() is never called here
 * so active Express status/analysis reads are unaffected. A fresh transaction
 * object is created per attempt by transaction().
 */
export const REFRESH_TRANSPORT_RETRY_DELAYS_MS = Object.freeze([5000, 15000]);
const testTimingOverride = name => process.env.NODE_ENV !== 'production' &&
  (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT !== undefined) ? process.env[name] : undefined;
export function refreshTransportRetryDelays() {
  const raw = testTimingOverride('WB_REFRESH_TRANSPORT_RETRY_DELAYS_MS');
  if (raw === undefined || raw === null) return [...REFRESH_TRANSPORT_RETRY_DELAYS_MS];
  const text = String(raw).trim().toLowerCase();
  if (text === '' ) return [...REFRESH_TRANSPORT_RETRY_DELAYS_MS];
  if (text === 'off' || text === 'none' || text === 'disabled') return [];
  const parsed = String(raw)
    .split(',')
    .map((s) => Number(String(s).trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return parsed.length > 0 ? parsed : [...REFRESH_TRANSPORT_RETRY_DELAYS_MS];
}
import {
  acquireRefreshLock,
  compareDatasetContent,
  paginationProof,
  successfulSourceCheckTime,
  canonicalDecimalString,
  computeDatasetState,
  countObservations,
  deleteObservationKeysInner,
  finishFetchRun,
  forceReleaseRefreshLock,
  getDatasetState,
  getFetchRunStatus,
  getIndicatorByMetricKey,
  getLatestFetchRun,
  getObservationsForCompare,
  getRefreshCatalog,
  getRefreshVintageFloors,
  observationTransportBatchRows,
  parseProgressSummary,
  refreshLockStatus,
  renewRefreshLock,
  releaseRefreshLock,
  setRefreshLockRunId,
  startFetchRun,
  transaction,
  upsertCountriesInner,
  upsertDatasetStateInner,
  upsertIndicatorInner,
  upsertIngestYearStats,
  upsertIngestYearStatsInner,
  upsertObservationsInner,
  updateObservationsProvenanceInner,
} from '../db/repository.js';
import {
  buildUniverse,
  classifyObservation,
  createUniverseIndex,
  normalizeIso3,
  OBSERVATION_REJECTIONS,
} from '../domain/universe.js';
import {
  fetchCountryMetadata,
  fetchIndicatorMetadata,
  fetchIndicatorSeries,
  WorldBankPayloadError,
  WDI_SOURCE_NAME,
} from './client.js';

/** Process-level refresh lock. Prevents overlapping ingests in one process. */
let refreshInProgress = false;
// A shared-source refresh owns the process until every attempted target has
// finished, including the gap between two independent publish transactions.
let coordinatedRefreshInProgress = false;
/** Last progress snapshot, exposed through /api/data-status. */
let lastProgress = null;

/** Shared tombstone for released staged-row arrays (Phase 6C O2). */
const EMPTY_RELEASED_ROWS = Object.freeze([]);

/**
 * Cooldown between automatic refresh attempts after a recorded failure.
 * Manual refreshes (POST /api/data/refresh) always attempt immediately;
 * only automatic triggers back off, so a down World Bank API cannot cause a
 * refresh loop while still allowing recovery on the next window.
 */
export const AUTO_REFRESH_FAIL_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * Conservative retry schedule for FAILED automatic refreshes (Phase 6C,
 * Part 7). Delays grow 5m → 15m → 30m → 60m and stay at 60m afterwards.
 * Override in tests with WB_REFRESH_RETRY_DELAYS_MS="100,200" (comma-separated ms).
 *
 * Semantics (separate from the 24h TTL):
 *   TTL   decides when a refresh/check becomes DUE (getCacheStatus).
 *   Retry decides when a FAILED automatic attempt gets another opportunity.
 * A retry fires only through maybeAutoRefresh(), so all single-flight guards
 * (fresh cache, in-process flag, SQLite lock) still apply: a retry can never
 * overlap another refresh, and if the cache became fresh meanwhile the retry
 * is a no-op. lastSuccessAt advances only on fully successful runs.
 *
 * Durability: IN-PROCESS ONLY. A Render restart drops the timer; recovery
 * then comes from the boot stale-check (maybeAutoRefresh on stale cache),
 * never from a duplicated loop — at most one timer exists per process
 * (scheduleRefreshRetry is a no-op while one is pending).
 */
export const REFRESH_RETRY_DELAYS_MS = Object.freeze([5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000]);
let refreshRetryTimer = null;
let scheduledRetryDelayMs = null;
let scheduledRetryHandle = null;
let consecutiveAutoFailures = 0;

/** Parse the retry schedule: env override (tests) or the default ladder. */
export function refreshRetryDelays() {
  const raw = testTimingOverride('WB_REFRESH_RETRY_DELAYS_MS');
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = String(raw)
      .split(',')
      .map((s) => Number(String(s).trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);
    if (parsed.length > 0) return parsed;
  }
  return [...REFRESH_RETRY_DELAYS_MS];
}

/** Delay before the Nth consecutive-failure retry (0-based; capped at the last rung). */
export function getRefreshRetryDelayMs(failureIndex) {
  const ladder = refreshRetryDelays();
  const i = Math.max(0, Math.min(Number(failureIndex) || 0, ladder.length - 1));
  return ladder[i];
}

/** Observable retry state (for /api/data-status futures and tests). */
export function getRefreshRetryState() {
  return {
    scheduled: refreshRetryTimer !== null,
    consecutiveFailures: consecutiveAutoFailures,
    nextDelayMs: refreshRetryTimer !== null ? scheduledRetryDelayMs : null,
  };
}

/** Cancel a pending retry, if any. Idempotent. */
export function cancelScheduledRefreshRetry() {
  if (refreshRetryTimer !== null) {
    clearTimeout(refreshRetryTimer);
    refreshRetryTimer = null;
    scheduledRetryDelayMs = null;
    scheduledRetryHandle = null;
  }
}

/**
 * Reset the consecutive-failure count (called on every successful refresh)
 * and drop any pending retry: fresh data needs no retry.
 */
export function noteRefreshSuccess() {
  consecutiveAutoFailures = 0;
  cancelScheduledRefreshRetry();
}

/**
 * Schedule one background retry of a failed AUTOMATIC refresh. Single-flight:
 * at most one timer per process; overlapping fires re-enter through
 * maybeAutoRefresh() guards. Manual/script callers never schedule (their
 * caller owns retrying); tests can force tiny delays via
 * WB_REFRESH_RETRY_DELAYS_MS.
 *
 * @returns the retry state after scheduling (or the existing pending state).
 */
export function scheduleRefreshRetry(db, { trigger = 'ttl', onWarn = null, sync = null, notBeforeMs = 0 } = {}) {
  // Test kill-switch (teardown only): never set in production.
  if (testTimingOverride('WB_REFRESH_RETRY_DISABLED') === '1') return getRefreshRetryState();
  if (refreshRetryTimer !== null) return getRefreshRetryState();
  const delay = Math.min(2_147_483_647, Math.max(getRefreshRetryDelayMs(consecutiveAutoFailures), notBeforeMs - Date.now()));
  consecutiveAutoFailures += 1;
  scheduledRetryDelayMs = delay;
  scheduledRetryHandle = db;
  refreshRetryTimer = setTimeout(() => {
    refreshRetryTimer = null;
    scheduledRetryDelayMs = null;
    scheduledRetryHandle = null;
    maybeAutoRefresh(db, { onWarn, ignoreCooldown: true, sync }).then(
      () => {},
      (error) => {
        onWarn?.({ message: `Scheduled refresh retry failed to launch: ${error.message}` });
      },
    );
  }, delay);
  if (typeof refreshRetryTimer.unref === 'function') refreshRetryTimer.unref();
  return getRefreshRetryState();
}

export function isRefreshInProgress() {
  return refreshInProgress || coordinatedRefreshInProgress;
}

export function isDatabaseRefreshInProgress() { return refreshInProgress; }

export function getIngestProgress() {
  return lastProgress;
}

/**
 * Derive the ingestion year range.
 * Always reaches back one extra year when possible so YoY is available for the
 * first selected year.
 *
 * @param {number} startYear
 * @param {number} endYear
 */
export function deriveFetchRange(startYear, endYear) {
  return { fetchedStartYear: startYear - 1, fetchedEndYear: endYear };
}

/**
 * Fetch country metadata into a STAGED payload (no database writes).
 *
 * Staging rule: everything fetched from the World Bank lives in memory until
 * the atomic publish step. A failed refresh therefore cannot leave a
 * half-written mix behind — the previous dataset is never touched first.
 *
 * @returns {{ universe: object, countries: object[], lastUpdated: string|null, requests: number }}
 */
export async function fetchCountryMetadataPayload(options = {}) {
  const result = await fetchCountryMetadata({
    onProgress: options.onProgress,
    onAttempt: options.onAttempt,
    onRetry: options.onRetry,
    onTiming: options.onTiming,
    deadlineAt: options.deadlineAt,
  });

  const ids = new Set();
  for (const [index, row] of result.rows.entries()) {
    if (typeof row?.id !== 'string' || !/^[A-Z0-9]{3}$/.test(row.id)
        || typeof row.name !== 'string' || !row.name.trim()
        || typeof row.region?.id !== 'string' || typeof row.region?.value !== 'string') {
      throw new WorldBankPayloadError(`Invalid World Bank country metadata at row ${index + 1}.`);
    }
    if (ids.has(row.id)) throw new WorldBankPayloadError(`Duplicate World Bank country metadata at row ${index + 1}.`);
    ids.add(row.id);
  }
  const universe = buildUniverse(result.rows);

  if (universe.eligibleCount === 0) {
    throw new Error(
      'Country metadata produced an empty eligible universe; refusing to continue.',
    );
  }

  return {
    universe,
    countries: universe.countries,
    lastUpdated: result.lastUpdated,
    requests: result.requests,
    declaredTotal: result.declaredTotal,
    receivedRows: result.rows.length,
  };
}

/**
 * Fetch one indicator series into a STAGED payload (no database writes).
 *
 * Same classification, counters, and raw-value handling as the historical
 * ingest path; the only difference is destination: staged rows carry the
 * metric key and are resolved to indicator ids inside the publish
 * transaction, after every requested indicator has been validated.
 *
 * @param {string} metricKey
 * @param {number} fetchedStartYear inclusive
 * @param {number} fetchedEndYear inclusive
 * @param {{eligibleIso3Set: Set<string>, aggregateIso3Set: Set<string>, economyIds?: Map<string, string>, eligibleSourceIds?: Set<string>}} universeIndex
 *        indexes built by domain/universe.js createUniverseIndex()
 * @param {{onProgress?: Function, onWarn?: Function}} [options]
 */
export async function fetchIndicatorPayload(
  metricKey,
  fetchedStartYear,
  fetchedEndYear,
  universeIndex,
  options = {},
) {
  const metric = METRICS[metricKey];
  if (!metric) throw new Error(`Unknown metric key: ${metricKey}`);

  const { eligibleIso3Set, aggregateIso3Set = new Set(), economyIds, eligibleSourceIds } = universeIndex ?? {};

  // A failed lookup cannot certify an indicator label or source. Keep
  // the previously published generation and retry through the usual policy.
  const indicatorMeta = await fetchIndicatorMetadata(metric.indicatorCode, { onAttempt: options.onAttempt, onRetry: options.onRetry, onTiming: options.onTiming, deadlineAt: options.deadlineAt });
  if (!indicatorMeta) {
    throw new WorldBankPayloadError(`World Bank indicator metadata is missing for ${metric.indicatorCode}.`);
  }

  const series = await fetchIndicatorSeries(
    metric.indicatorCode,
    fetchedStartYear,
    fetchedEndYear,
    { onProgress: options.onProgress, onAttempt: options.onAttempt, onRetry: options.onRetry, onTiming: options.onTiming, deadlineAt: options.deadlineAt },
  );

  const stagedRows = [];

  // One counter per meaning; the map below is the ONLY place that translates a
  // rejection code from domain/universe.js into an audit counter.
  const counters = {
    rowsRetrieved: series.rows.length, // every row RECEIVED from the API
    rowsWithValue: 0,
    rowsUpserted: 0,
    rowsNullSkipped: 0,
    rowsNonFiniteSkipped: 0,
    rowsInvalidYear: 0,
    rowsBlankIso3Skipped: 0,
    rowsAggregateExcluded: 0,
    rowsAggregateStored: 0,
    rowsUnknownCountry: 0,
  };

  const REJECTION_COUNTER = {
    [OBSERVATION_REJECTIONS.MISSING_VALUE]: 'rowsNullSkipped',
    [OBSERVATION_REJECTIONS.NON_FINITE_VALUE]: 'rowsNonFiniteSkipped',
    [OBSERVATION_REJECTIONS.INVALID_YEAR]: 'rowsInvalidYear',
    [OBSERVATION_REJECTIONS.BLANK_ISO3]: 'rowsBlankIso3Skipped',
    [OBSERVATION_REJECTIONS.AGGREGATE_ENTITY]: 'rowsAggregateExcluded',
    [OBSERVATION_REJECTIONS.UNKNOWN_COUNTRY]: 'rowsUnknownCountry',
  };

  // Per-year split of the same counters. This is what lets the coverage
  // explanation show which years lost rows to the universe rule, as a fact,
  // instead of guessing why a yearly total changed.
  const yearStats = new Map();
  const statsForYear = (year) => {
    const key = Number.isFinite(year) ? year : null;
      if (!yearStats.has(key)) {
        yearStats.set(key, {
          year: key,
          rowsReceived: 0,
          rowsWithValue: 0,
          rowsWritten: 0,
          rowsNullSkipped: 0,
          rowsNonFiniteSkipped: 0,
          rowsInvalidYear: 0,
          rowsBlankIso3Skipped: 0,
          rowsAggregateExcluded: 0,
          rowsAggregateStored: 0,
          rowsUnknownCountry: 0,
        });
      }
    return yearStats.get(key);
  };

  const identities = new Set();
  for (const [index, raw] of series.rows.entries()) {
    const invalid = (field) => new WorldBankPayloadError(
      `Invalid World Bank ${field} for ${metric.indicatorCode} at observation ${index + 1}.`,
    );
    if (!((typeof raw.date === 'string' && /^\d{4}$/.test(raw.date))
        || (Number.isInteger(raw.date) && raw.date >= 1000 && raw.date <= 9999))) throw invalid('annual year');
    const year = Number(raw.date);
    if (year < fetchedStartYear || year > fetchedEndYear) throw invalid('year outside requested range');
    const iso3 = raw.countryiso3code ?? '';
    if (typeof iso3 !== 'string' || (iso3 !== '' && !/^[A-Z0-9]{3}$/.test(iso3))) {
      throw invalid('economy code');
    }
    // Blank ISO3s are legitimate for some aggregates. Their source entity
    // identifier distinguishes them for duplicate detection, never ranking.
    const sourceEntity = raw.country?.id;
    if (sourceEntity != null && (typeof sourceEntity !== 'string' || !/^[A-Z0-9]{2,3}$/.test(sourceEntity))) {
      throw invalid('source economy code');
    }
    if (!iso3 && !sourceEntity) throw invalid('missing economy identity');
    if (!iso3 && eligibleSourceIds?.has(sourceEntity)) throw invalid('missing economy code for a ranked economy');
    const expectedSourceEntity = economyIds?.get(iso3);
    if (expectedSourceEntity && sourceEntity && sourceEntity !== expectedSourceEntity && sourceEntity !== iso3) {
      throw invalid('mismatched economy identity');
    }
    const identity = iso3 ? `iso3:${iso3}:${year}` : `source:${sourceEntity}:${year}`;
    if (identities.has(identity)) throw invalid('duplicate observation identity');
    identities.add(identity);
    const lexical = canonicalDecimalString(raw.value);
    if (raw.value != null && lexical === null) throw invalid('numeric value');
    const rawValue = lexical === null ? null : Number(lexical);
    const perYear = statsForYear(year);
    perYear.rowsReceived += 1;

    if (rawValue !== null && Number.isFinite(rawValue) && Number.isFinite(year)) {
      counters.rowsWithValue += 1;
      perYear.rowsWithValue += 1;
    }

    const verdict = classifyObservation(
      { iso3: raw?.countryiso3code, value: rawValue, year },
      eligibleIso3Set,
      { aggregateIso3Set },
    );

    if (!verdict.eligible) {
      // Official aggregate observations are STORED (Phase 5), typed by
      // countries.is_aggregate and never ranked. The AGGREGATE_ENTITY verdict
      // already guarantees a finite value, a valid year and membership in the
      // aggregate set (rejection precedence), so the row is staged identically
      // to a country observation and flows through the same atomic publish.
      if (verdict.reason === OBSERVATION_REJECTIONS.AGGREGATE_ENTITY) {
        const aggregateIso3 = normalizeIso3(raw?.countryiso3code);
        if (aggregateIso3 && aggregateIso3Set?.has(aggregateIso3)) {
          counters.rowsAggregateStored += 1;
          perYear.rowsAggregateStored += 1;
          perYear.rowsWritten += 1;
          stagedRows.push({
            metricKey,
            countryId: aggregateIso3,
            year,
            value: rawValue,
            valueRaw: lexical,
            wbLastUpdated: series.lastUpdated,
          });
          continue;
        }
      }
      const counter = REJECTION_COUNTER[verdict.reason];
      if (counter) {
        counters[counter] += 1;
        perYear[counter] += 1;
      }
      continue;
    }

    perYear.rowsWritten += 1;
    // Preserve the canonical decimal string alongside the numeric value.
    // When the API sent a string decimal that round-trips, keep its lexical
    // form; otherwise store the shortest round-trip of the parsed double.
    stagedRows.push({
      metricKey,
      countryId: verdict.iso3,
      year,
      value: verdict.value,
      valueRaw: lexical,
      wbLastUpdated: series.lastUpdated,
    });
  }

  // Staged, not yet written: rowsUpserted here counts rows validated for
  // publication. They reach the observations table only inside the atomic
  // publish transaction, after every requested indicator has succeeded.
  counters.rowsUpserted = stagedRows.length;

  return {
    metricKey,
    indicatorCode: metric.indicatorCode,
    indicatorName: indicatorMeta?.name ?? metric.label,
    indicatorUnit: indicatorMeta?.unit || metric.unit,
    indicatorSource: WDI_SOURCE_NAME,
    indicatorSourceNote: indicatorMeta?.sourceNote ?? null,
    stagedRows,
    ...counters,
    yearStats: [...yearStats.values()].sort((a, b) => (a.year ?? -1) - (b.year ?? -1)),
    lastUpdated: series.lastUpdated,
    requests: series.requests,
    pagesFetched: series.pagesFetched,
    declaredTotal: series.declaredTotal,
    completeness: series.completeness,
  };
}

/**
 * Run a full refresh: metadata first, then every indicator.
 *
 * @param {{ startYear?:number, endYear?:number, trigger?:string, indicators?:string[], db?:object }} options
 */
/**
 * Inspect the cross-process refresh lock without acquiring it.
 * Used by the status endpoint and by boot recovery.
 */
export async function getRefreshLockState(db) {
  const handle = db ?? getDb();
  const row = await refreshLockStatus(handle);
  return { locked: Boolean(row?.locked), runId: row?.runId ?? null, holder: row?.holder ?? null, updatedAt: row?.updatedAt ?? null };
}

/**
 * Recover a stale SQLite refresh lock left behind by a crashed holder.
 * Releases it and returns the previous state for the audit trail. Never
 * releases the in-memory flag of a live refresh in this process.
 */
export async function recoverRefreshLock(db, reason = 'boot recovery') {
  const handle = db ?? getDb();
  return await forceReleaseRefreshLock(handle, reason);
}

export const REFRESH_LOCK_LEASE_MS = 30 * 60 * 1000;
const REFRESH_LOCK_HEARTBEAT_MS = 60 * 1000;

/** A fresh remote lock may belong to another live process. Recover only a
 * proved dead local owner or an expired lease, then recheck it atomically. */
export async function recoverAbandonedRefreshLock(db, { local = false, now = Date.now(), reason = 'abandoned refresh recovery' } = {}) {
  const previous = await refreshLockStatus(db);
  if (!previous?.locked) return { previous, skipped: true };
  let dead = false;
  if (local) {
    const match = /:pid-(\d+)(?::|$)/.exec(previous.holder ?? '');
    if (match && Number(match[1]) === process.pid && !isRefreshInProgress()) dead = true;
    else if (match) {
      try { process.kill(Number(match[1]), 0); }
      catch (error) { dead = error.code === 'ESRCH'; }
    }
  }
  const updated = Date.parse(previous.updatedAt);
  if (!dead && !(Number.isFinite(updated) && now - updated >= REFRESH_LOCK_LEASE_MS)) return { previous, skipped: true };
  return forceReleaseRefreshLock(db, reason, previous);
}

/**
 * Phase 6C O10: exact unchanged-indicator proof.
 *
 * Compares the freshly fetched+validated staged rows against what is already
 * stored for the same indicator and year range. Returns true ONLY when the
 * two sets are element-identical: same row count, same (country, year)
 * identities, same numeric value AND same value_raw string on every row.
 *
 * False-positive direction is safe by construction: ANY doubt (count
 * mismatch, missing row, extra row, changed value, changed raw string,
 * non-string raw forms) returns false, i.e. "cannot prove unchanged" means
 * PROCESS THE INDICATOR. Only an exact match skips the delete+upsert writes.
 *
 * What this evidence proves: the World Bank payload for this indicator and
 * range, after the canonical classification/normalization in
 * fetchIndicatorPayload, is byte-identical to the stored dataset — so
 * rewriting it would be a no-op (same rows, same values; a delete+reinsert
 * of identical rows included). It does NOT rely on the `lastupdated`
 * metadata string, which alone can never prove content equality.
 *
 * @param {{countryId:string, year:number, value:number, valueRaw:string|null}[]} stored
 * @param {{countryId:string, year:number, value:number, valueRaw:string|null}[]} staged
 */
export function isIndicatorPayloadUnchanged(stored, staged) {
  if (!Array.isArray(stored) || !Array.isArray(staged)) return false;
  if (stored.length !== staged.length) return false;
  const byKey = new Map();
  for (const row of stored) {
    const key = `${row.countryId}\n${row.year}`;
    if (byKey.has(key)) return false; // stored duplicates: cannot prove; process.
    byKey.set(key, row);
  }
  for (const row of staged) {
    const key = `${row.countryId}\n${row.year}`;
    const match = byKey.get(key);
    if (!match) return false;
    if (!Object.is(match.value, row.value) && match.value !== row.value) return false;
    if ((match.valueRaw ?? null) !== (row.valueRaw ?? null)) return false;
    byKey.delete(key);
  }
  return byKey.size === 0;
}

/**
 * Distinct World Bank provenance stamps carried by the STORED rows of one
 * indicator/range, plus whether any row carries no stamp at all.
 *
 * Used to decide whether a value-identical payload still needs a metadata-only
 * provenance advance: the stored rows must all carry the CURRENT upstream
 * release stamp for the dataset vintage to describe the release the pipeline
 * has actually retrieved.
 *
 * @param {{wbLastUpdated?:string|null}[]} stored
 * @returns {{stamps:string[], hasUnstamped:boolean, rowCount:number}}
 */
export function collectStoredVintages(stored) {
  const stamps = new Set();
  let hasUnstamped = false;
  let rowCount = 0;
  for (const row of stored ?? []) {
    rowCount += 1;
    const stamp = row?.wbLastUpdated ?? null;
    if (stamp === null || stamp === '') hasUnstamped = true;
    else stamps.add(stamp);
  }
  return { stamps: [...stamps].sort(), hasUnstamped, rowCount };
}

/**
 * Whether the stored rows of an indicator still carry the CURRENT upstream
 * release stamp.
 *
 * True means a metadata-only provenance advance is required: the economic
 * values are identical (O10 proved it) but the stored rows describe an
 * older release than the payload just retrieved.
 */
export function storedVintageNeedsAdvance(storedVintages, upstreamVintage) {
  if (!storedVintages) return false;
  if (upstreamVintage === null || upstreamVintage === undefined || upstreamVintage === '') return false;
  if (storedVintages.rowCount === 0) return false;
  if (storedVintages.hasUnstamped) return true;
  if (storedVintages.stamps.length !== 1) return true;
  return storedVintages.stamps[0] !== upstreamVintage;
}

/**
 * Phase 7D-2: exact country-metadata unchanged proof.
 *
 * Compares staged country rows against stored rows with the EXACT
 * normalization the publish builder (upsertCountriesInner) applies, so a
 * skip means the upsert would rewrite identical values. `updated_at` is
 * excluded: it is write-time bookkeeping, not source data (comparing it
 * would force a rewrite every refresh).
 *
 * False-positive direction is safe by construction: ANY doubt (missing
 * row, extra staged row, changed source field, non-array input) returns
 * false, i.e. "cannot prove unchanged" means WRITE. Extra stored rows
 * (entities the source no longer lists) are left untouched by both paths —
 * the upsert never deletes — so they never force a write.
 */
function changedCountryMetadata(stored, staged) {
  if (!Array.isArray(stored) || !Array.isArray(staged)) return null;
  const norm = (row, fallbackIso) => [
    row.id,
    row.iso2 ?? null,
    row.iso3 ?? fallbackIso ?? row.id ?? null,
    row.name ?? null,
    row.region ?? null,
    row.regionId ?? row.region_id ?? null,
    row.adminRegion ?? row.admin_region ?? null,
    row.incomeLevel ?? row.income_level ?? null,
    row.lendingType ?? row.lending_type ?? null,
    row.capitalCity ?? row.capital_city ?? null,
    row.isAggregate !== undefined ? (row.isAggregate ? 1 : 0) : (row.is_aggregate ?? 0),
    row.aggregateReason ?? row.aggregate_reason ?? null,
  ];
  const byId = new Map();
  const changed = [];
  for (const row of stored) {
    if (row == null || row.id == null) return null;
    if (byId.has(row.id)) return null; // stored duplicates: process all.
    byId.set(row.id, norm(row));
  }
  for (const row of staged) {
    if (row == null || row.id == null) return null;
    const match = byId.get(row.id);
    const stagedNorm = norm(row, row.iso3 ?? row.id);
    if (!match || stagedNorm.some((value, i) => !Object.is(match[i], value) && match[i] !== value)) {
      changed.push(row);
    }
    byId.delete(row.id);
  }
  return changed;
}

export function isCountriesPayloadUnchanged(stored, staged) {
  return changedCountryMetadata(stored, staged)?.length === 0;
}
/**
 * Phase 8O — temp-file staging for changed indicator payloads.
 *
 * The acquisition loop (no transaction open) spills each CHANGED indicator's
 * staged rows to one JSONL file and immediately releases the in-memory rows,
 * so peak memory stays at one indicator even when many indicators changed.
 * Unchanged indicators never touch disk (their rows are released outright).
 * The short publish transaction replays the files one indicator at a time.
 *
 * Zero Turso cost: these files live on local ephemeral disk (os.tmpdir),
 * never in the production database. JSON numbers round-trip finite doubles
 * exactly, and value_raw strings pass through verbatim, so replayed rows
 * are element-identical to the validated staged rows (the O10 proof itself
 * always runs on the in-memory rows before any spill).
 */
function sanitizeStagingName(metricKey) {
  return String(metricKey ?? 'indicator').replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** Create a unique per-attempt staging directory. Throws on failure. */
async function createStagingDir(runId) {
  const prefix = `wb-refresh-staging-p${process.pid}-r${runId ?? 'norun'}-`;
  return await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** Spill one indicator's staged rows to `<dir>/<metricKey>.jsonl`. Returns the file path. */
async function spillStagedRows(dir, metricKey, rows) {
  const file = path.join(dir, `${sanitizeStagingName(metricKey)}.jsonl`);
  const lines = rows.map((row) =>
    JSON.stringify({
      countryId: row.countryId,
      year: row.year,
      value: row.value,
      valueRaw: row.valueRaw ?? null,
      wbLastUpdated: row.wbLastUpdated ?? null,
    }),
  );
  const text = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  await fs.promises.writeFile(file, text, 'utf8');
  return { file, digest: createHash('sha256').update(text).digest('hex') };
}

/** Replay one spilled file back into staged-row objects (one indicator at a time). */
async function readSpilledRows({ file, digest }) {
  const text = await fs.promises.readFile(file, 'utf8');
  if (createHash('sha256').update(text).digest('hex') !== digest) {
    throw new WorldBankPayloadError('World Bank staging content changed before publication.');
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const parsed = JSON.parse(line);
    rows.push({
      countryId: parsed.countryId,
      year: parsed.year,
      value: parsed.value,
      valueRaw: parsed.valueRaw ?? null,
      wbLastUpdated: parsed.wbLastUpdated ?? null,
    });
  }
  return rows;
}

/** Best-effort staging cleanup (never throws; the OS reclaims tmp eventually). */
async function cleanupStagingDir(dir) {
  if (!dir) return;
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch {
    // Best effort only.
  }
}

/** One independently validated acquisition, replayed to each store. Only the
 * current indicator is held in memory; replay files retain the raw strings,
 * identity and vintage, with the existing digest check. */
function acquisitionProof(results, requests, origin) {
  if (!(requests > 0)) throw new WorldBankPayloadError('A new acquisition proof requires actual source requests.');
  const series = results.map(result => ({ code: result.indicatorCode,
    pagesFetched: result.completeness?.pagesFetched, declaredPages: result.completeness?.declaredPages,
    declaredTotal: result.completeness?.declaredTotal, receivedRows: result.completeness?.receivedRows }));
  return { kind: 'acquisition', id: randomUUID(), checkedAt: new Date().toISOString(), requests, origin,
    pagesFetched: series.reduce((sum, item) => sum + (item.pagesFetched ?? 0), 0), series };
}

function createSharedSource(metricKeys) {
  let country = null;
  let countryError = null;
  let directory = null;
  let replayable = true;
  let requests = 0;
  let evidence = null;
  const entries = new Map();
  return {
    recordAttempt() { requests += 1; },
    get requests() { return requests; },
    get proof() { return evidence; },
    evidence(results, origin) {
      evidence ??= acquisitionProof(results, requests, origin);
      return evidence;
    },
    async countries(load) {
      if (country) return { ...country, requests: 0 };
      if (countryError) throw countryError;
      try { country = await load(); }
      catch (error) { countryError = error; throw error; }
      return { ...country };
    },
    async indicator(key, load) {
      const previous = entries.get(key);
      if (previous?.error) throw previous.error;
      if (previous?.staged) return { ...previous.payload, requests: 0, pagesFetched: 0,
        stagedRows: await readSpilledRows(previous.staged) };
      if (evidence) throw new WorldBankPayloadError(`Validated shared acquisition is not replayable for ${key}.`);
      let result;
      try { result = await load(); }
      catch (error) { entries.set(key, { error }); throw error; }
      try {
        directory ??= await createStagingDir('shared');
        const { stagedRows, ...payload } = result;
        entries.set(key, { payload, staged: await spillStagedRows(directory, key, stagedRows) });
      } catch {
        // Losing the optional replay must not invalidate a safe active publish.
        replayable = false;
      }
      return result;
    },
    get complete() { return replayable && country !== null && metricKeys.every(key => entries.get(key)?.staged); },
    async close() { await cleanupStagingDir(directory); entries.clear(); country = null; },
  };
}

/** Per-server coordination state; no production handles are opened by tests
 * or by ordinary analytical reads. */
export function createRefreshSynchronization({ identify, open, configured = ['sqlite', 'turso'] }) {
  return { identify, open, configured: new Set(configured), targets: {}, pending: null, nextCheckAt: 0, checking: false, revision: 0 };
}

export function getSynchronizationStatus(sync) {
  if (!sync) return null;
  return { enabled: sync.configured.size > 1, targets: [...new Set([...sync.configured, ...Object.keys(sync.targets)])].map(id => ({ id, ...sync.targets[id] })),
    retryAt: sync.pending ? new Date(sync.pending.dueAt).toISOString() : null, decision: sync.decision ?? null };
}

export async function closeRefreshSynchronization(sync) {
  if (!sync) return;
  await sync.pending?.source?.close();
  sync.pending = null;
}

/**
 * Phase 8B: append one per-indicator execution record to the in-memory
 * progress ledger (no database writes, bounded to one entry per requested
 * metric key). Statuses: 'published' (rows rewritten), 'unchanged' (O10
 * proved identical, zero writes), 'failed' (fetch error, with message).
 * Execution progress, NOT publication state: entries recorded before a
 * rollback describe work that was rolled back.
 */
function recordStep(metricKey, status, extra = {}) {
  if (!Array.isArray(lastProgress.steps)) lastProgress.steps = [];
  const entry = {
    metricKey,
    label: METRICS[metricKey]?.label ?? metricKey,
    status,
    at: new Date().toISOString(),
    ...extra,
  };
  const index = lastProgress.steps.findIndex((s) => s.metricKey === metricKey);
  if (index >= 0) lastProgress.steps[index] = entry;
  else lastProgress.steps.push(entry);
}

/**
 * Phase 8E: build the ONE terminal persisted indicator summary for a refresh.
 * Snapshot of the in-memory ledger at completion: every requested metric key,
 * display labels, per-indicator terminal status (published = updated,
 * unchanged = up to date, failed + error), rows where known, plus counts and
 * the completion timestamp. Metadata only — never observation rows — and
 * written ONCE as part of the existing finishFetchRun UPDATE (no extra
 * statement, no per-indicator writes). O10/O7/O8 unaffected: this never
 * influences publish decisions, transaction boundaries, or verification.
 */
export function buildFinalProgressSummary({ stage, status, trigger } = {}) {
  const metricKeys = Array.isArray(lastProgress?.metricKeys)
    ? [...lastProgress.metricKeys]
    : [...PRODUCTION_METRIC_KEYS];
  const labels =
    lastProgress?.labels && typeof lastProgress.labels === 'object'
      ? { ...lastProgress.labels }
      : Object.fromEntries(metricKeys.map((k) => [k, METRICS[k]?.label ?? k]));
  const steps = metricKeys.map((metricKey) => {
    const found = Array.isArray(lastProgress?.steps)
      ? lastProgress.steps.find((s) => s?.metricKey === metricKey)
      : null;
    if (found) {
      return {
        metricKey,
        label: found.label ?? labels[metricKey] ?? metricKey,
        status: found.status,
        ...(Number.isFinite(found.rows) ? { rows: found.rows } : {}),
        ...(found.error ? { error: String(found.error).slice(0, 500) } : {}),
        ...(found.provenanceUpdated ? { provenanceUpdated: true } : {}),
        ...(found.at ? { at: found.at } : {}),
      };
    }
    return { metricKey, label: labels[metricKey] ?? metricKey, status: 'not_attempted' };
  });
  const count = (s) => steps.filter((x) => x.status === s).length;
  return {
    version: 1,
    stage: stage ?? lastProgress?.stage ?? null,
    status: status ?? lastProgress?.summary?.status ?? null,
    outcome: lastProgress?.outcome ?? (status === 'success' ? (count('published') ? 'success_changed' : 'success_unchanged') : status === 'partial' ? 'source_partial' : null),
    ...(lastProgress?.failurePhase ? { failurePhase: lastProgress.failurePhase } : {}),
    trigger: trigger ?? lastProgress?.trigger ?? null,
    startedAt: lastProgress?.startedAt ?? null,
    completedAt: new Date().toISOString(),
    ...(lastProgress?.timing ? { timing: lastProgress.timing } : {}),
    metricKeys,
    labels,
    steps,
    counts: {
      total: steps.length,
      updated: count('published'),
      unchanged: count('unchanged'),
      failed: count('failed'),
      notAttempted: count('not_attempted'),
    },
  };
}

function validateRefreshRequest(options) {
  const requestedStartYear = options.startYear ?? config.ingestStartYear;
  const requestedEndYear = options.endYear ?? config.ingestEndYear;
  const { fetchedStartYear, fetchedEndYear } = deriveFetchRange(requestedStartYear, requestedEndYear);
  if (!Number.isInteger(requestedStartYear) || !Number.isInteger(requestedEndYear)
      || fetchedStartYear < 1000 || fetchedEndYear > 9999 || requestedStartYear > requestedEndYear) {
    throw new WorldBankPayloadError('Refresh requires an ordered four-digit annual range.');
  }
  const requestedMetrics = options.indicators ?? PRODUCTION_METRIC_KEYS;
  if (!Array.isArray(requestedMetrics) || requestedMetrics.length === 0) {
    throw new WorldBankPayloadError('Refresh requires at least one registered indicator.');
  }
  const metricKeys = [...new Set(requestedMetrics)];
  for (const key of metricKeys) {
    if (!isProductionMetric(key)) {
      const error = new Error(`Refresh supports production metrics only: "${key}" is not production-enabled.`);
      error.code = 'INVALID_INDICATOR';
      error.httpStatus = 400;
      throw error;
    }
  }
  return { requestedStartYear, requestedEndYear, fetchedStartYear, fetchedEndYear, metricKeys };
}

export async function refreshData(options = {}) {
  if (isRefreshInProgress()) {
    const error = new Error('A World Bank data refresh is already in progress.');
    error.code = 'REFRESH_IN_PROGRESS';
    throw error;
  }
  coordinatedRefreshInProgress = true;
  try {
    if (options.sync?.configured.size > 1) return await refreshSynchronized(options);
    const provider = options.sync?.identify(options.db ?? getDb());
    const summary = await refreshDatabase({ ...options, databaseTarget: options.databaseTarget ?? provider, sourceServingProvider: provider });
    if (summary.status === 'success') noteRefreshSuccess();
    return summary;
  } finally { coordinatedRefreshInProgress = false; }
}

/** Reuse an independently verified committed acquisition through the ordinary
 * delta publication path. Both database leases are held by the coordinator. */
async function reconcileCommittedPeer(donor, recipient, request, { recipientStatus, recipientId, donorId, reservation }) {
  const run = await getLatestFetchRun(donor);
  const proof = paginationProof(run);
  const { fetchedStartYear, fetchedEndYear, metricKeys } = validateRefreshRequest(request);
  const codes = metricKeys.map(key => METRICS[key].indicatorCode).sort();
  if (!proof) return { reason: 'DONOR_PAGINATION_UNVERIFIED' };
  if (run.fetched_start_year !== fetchedStartYear || run.fetched_end_year !== fetchedEndYear ||
      JSON.stringify(String(run.indicators).split(',').sort()) !== JSON.stringify(codes) ||
      metricKeys.length !== PRODUCTION_METRIC_KEYS.length) return { reason: 'DONOR_SCOPE_INCOMPATIBLE' };
  // Legacy direct acquisitions may supply their persisted audit. A historical
  // replay without pagination evidence cannot serve as a donor.
  const state = await getDatasetState(donor);
  if (!state || !state.observationCount) return { reason: 'DONOR_STATE_UNVERIFIED' };
  const storedChecks = verifiedGenerationChecks(state);
  const checksPassed = storedChecks
    ? (await runCheapIntegrityChecks(donor)).concat(await runMetadataIntegrityChecks(donor)).every(check => check.status === 'pass')
    : (await runIntegrityChecks(donor)).passed;
  if (!checksPassed) return { reason: 'DONOR_INTEGRITY_FAILED' };
  // A private SQLite can be behind the shared acquisition while still inside
  // its own TTL. Compare acquisition order, never the recipient's age alone.
  if (recipientStatus.paginationVerified && recipientStatus.lastSuccessAt > proof.checkedAt) {
    return { reason: 'DONOR_OLDER_THAN_RECIPIENT' };
  }
  const mayRebuild = recipientId === 'sqlite' && donorId === 'turso';
  if (!mayRebuild && (recipientStatus.empty || !(await compareDatasetContent(donor, recipient, { compareVintages: true })).identical)) {
    return { reason: 'PRIMARY_DIVERGENCE_REQUIRES_SOURCE' };
  }

  const [donorFloors, recipientFloors] = await Promise.all([
    getRefreshVintageFloors(donor, metricKeys, fetchedStartYear, fetchedEndYear),
    getRefreshVintageFloors(recipient, metricKeys, fetchedStartYear, fetchedEndYear),
  ]);
  const donorVintages = new Map(donorFloors.map(row => [row.metricKey, row.vintage]));
  if (recipientFloors.some(row => row.vintage && (!donorVintages.get(row.metricKey) || donorVintages.get(row.metricKey) < row.vintage))) return { reason: 'RECIPIENT_VINTAGE_AHEAD' };
  const catalog = await getRefreshCatalog(donor);
  const targetCatalog = await getRefreshCatalog(recipient);
  const countryIds = new Set(catalog.countries.map(row => row.id));
  const indicatorCodes = new Set(catalog.indicators.map(row => row.code));
  if (targetCatalog.countries.some(row => !countryIds.has(row.id)) || targetCatalog.indicators.some(row => !indicatorCodes.has(row.code))) return { reason: 'RECIPIENT_CATALOG_INCOMPATIBLE' };
  const stats = await queryAll(donor, 'SELECT * FROM ingest_year_stats WHERE fetch_run_id = ?', [run.id]);
  if (new Set(stats.map(row => row.metric_key)).size !== metricKeys.length ||
      stats.reduce((sum, row) => sum + row.rows_written, 0) !== state.observationCount ||
      stats.reduce((sum, row) => sum + row.rows_received, 0) !== run.rows_retrieved) return { reason: 'DONOR_AUDIT_UNVERIFIED' };
  const outside = await queryAll(recipient, 'SELECT 1 FROM observations WHERE year < ? OR year > ? LIMIT 1', [fetchedStartYear, fetchedEndYear]);
  if (outside.length) return { reason: 'RECIPIENT_SCOPE_EXTRAS' };
  const countries = catalog.countries.map(row => ({ id: row.id, iso2: row.iso2, iso3: row.iso3,
    name: row.name, region: row.region, regionId: row.region_id, adminRegion: row.admin_region,
    incomeLevel: row.income_level, lendingType: row.lending_type, capitalCity: row.capital_city,
    isAggregate: Boolean(row.is_aggregate), aggregateReason: row.aggregate_reason }));
  const eligible = countries.filter(row => !row.isAggregate);
  const aggregates = countries.filter(row => row.isAggregate);
  const snapshot = JSON.parse(run.universe_snapshot);
  const universe = { countries, eligible, aggregates, eligibleCount: eligible.length, aggregateCount: aggregates.length };
  const indicators = new Map(catalog.indicators.map(row => [row.metric_key, row]));
  // Compare audit coverage to actual committed tuples per indicator/year. All
  // source reads occur during preparation, before the destination transaction.
  const source = {
    async countries() { return { countries, universe, lastUpdated: snapshot.wbLastUpdated, requests: 0 }; },
    async indicator(metricKey) {
      const indicator = indicators.get(metricKey);
      const rows = await getObservationsForCompare(donor, indicator.id, 1000, 9999);
      const yearStats = stats.filter(row => row.metric_key === metricKey).map(row =>
        Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase()), value])));
      const actual = new Map();
      for (const row of rows) actual.set(row.year, (actual.get(row.year) ?? 0) + 1);
      const years = new Map(yearStats.map(row => [row.year, row.rowsWritten]));
      const vintages = new Set(rows.map(row => row.wbLastUpdated));
      if (rows.some(row => row.year < fetchedStartYear || row.year > fetchedEndYear) || vintages.size !== 1 || vintages.has(null) ||
          [...actual].some(([year, count]) => years.get(year) !== count) ||
          [...years].some(([year, count]) => (actual.get(year) ?? 0) !== count)) {
        throw new WorldBankPayloadError(`Committed peer coverage or vintage is unverified for ${metricKey}.`);
      }
      if (metricKey === metricKeys.at(-1)) {
        const after = await getDatasetState(donor);
        if (after?.contentVersion !== state.contentVersion || (await getLatestFetchRun(donor))?.id !== run.id) {
          throw new WorldBankPayloadError('Committed donor changed during synchronization.');
        }
      }
      const total = key => yearStats.reduce((sum, row) => sum + (row[key] ?? 0), 0);
      return { metricKey, indicatorCode: indicator.code, indicatorName: indicator.name, indicatorUnit: indicator.unit,
        indicatorSource: indicator.source, indicatorSourceNote: indicator.source_note, stagedRows: rows, yearStats,
        lastUpdated: [...vintages][0], rowsUpserted: rows.length, rowsRetrieved: total('rowsReceived'), rowsWithValue: total('rowsWithValue'),
        rowsNullSkipped: total('rowsNullSkipped'), rowsNonFiniteSkipped: total('rowsNonFiniteSkipped'),
        rowsInvalidYear: total('rowsInvalidYear'), rowsAggregateExcluded: total('rowsAggregateExcluded'),
        rowsAggregateStored: total('rowsAggregateStored'), rowsBlankIso3Skipped: total('rowsBlankIso3Skipped'),
        rowsUnknownCountry: total('rowsUnknownCountry'), pagesFetched: 0, requests: 0 };
    },
    evidence() { return { ...proof, checkedAt: successfulSourceCheckTime(run) }; },
  };
  const summary = await refreshDatabase({ ...request, db: recipient, trigger: 'peer', sourceReplay: source,
    heldLock: reservation, databaseTarget: recipientId, peerSnapshot: snapshot, peerEvidence: { provider: donorId, runId: run.id } });
  return summary.status === 'success' ? { summary } : { reason: 'PEER_PUBLICATION_INCOMPLETE' };
}

async function refreshSynchronized(options) {
  const sync = options.sync;
  sync.revision += 1;
  const activeDb = options.db ?? getDb();
  const activeId = sync.identify(activeDb);
  const retry = options.retryPending ? sync.pending : null;
  const validated = validateRefreshRequest(retry?.request ?? options);
  const request = { startYear: validated.requestedStartYear, endYear: validated.requestedEndYear, indicators: validated.metricKeys };
  const requestedTargets = retry?.ids ?? options.onlyTargets ?? [activeId, ...[...sync.configured].filter(id => id !== activeId)];
  const startedAt = retry?.startedAt ?? Date.now();
  const ttlHours = options.ttlHours ?? config.cacheTtlHours;
  const cachedProof = retry?.source?.proof;
  const cachedReplay = retry?.source?.complete && cachedProof &&
    Date.now() - Date.parse(cachedProof.checkedAt) < ttlHours * 3_600_000 ? retry.source : null;
  let source = cachedReplay ?? createSharedSource(request.indicators);
  let refreshServingAfterPeer = !cachedReplay && !requestedTargets.includes(activeId);
  let targets = refreshServingAfterPeer ? [...requestedTargets, activeId] : requestedTargets;
  const leaseTargets = options.automatic ? [...new Set([activeId, ...sync.configured])] : targets;
  if (options.automatic && !cachedReplay) targets = [...new Set([...targets, ...leaseTargets])];
  if (sync.pending?.source && sync.pending.source !== source) await sync.pending.source.close();
  sync.pending = null;
  let sourceReason = options.automatic ? 'ttl-expired' : (options.recoveryReason ? `recovery:${options.recoveryReason}` : 'manual');
  const decision = (mode, reason, rejections = []) => {
    sync.decision = { mode, reason, ...(rejections.length ? { rejections } : {}) };
  };
  decision('planning', options.automatic ? 'automatic' : 'manual');
  let leaseStartedAt = null;
  const failed = [];
  let requestsAtStart = source.requests;
  let activeSummary = null;
  let activeError = null;
  let activeProgress = lastProgress;
  let reusable = true;
  let sourceVintageDeferred = false;
  let retryNotBeforeMs = 0;
  const opened = new Map();
  const openErrors = new Map();
  const reservations = new Map();
  const vintageFloors = new Map();
  const releaseReservation = async id => {
    const reserved = reservations.get(id);
    if (!reserved) return;
    clearInterval(reserved.heartbeat);
    reservations.delete(id);
    try { await releaseRefreshLock(reserved.db, reserved.holder); } catch {}
  };
  try {
    // When both stores are reachable, reserve their existing leases in the
    // same provider order before the first WDI request. Opposite serving
    // modes therefore cannot each fetch while holding only their own lock.
    // An unreachable store does not prevent the other from refreshing.
    if (leaseTargets.length > 1) {
      for (const id of leaseTargets.filter(id => id !== activeId)) {
        try { opened.set(id, options.preparedTarget?.id === id ? options.preparedTarget : await sync.open(id)); }
        catch (error) { openErrors.set(id, error); sync.targets[id] = { ...sync.targets[id], state: 'failed', reason: 'TARGET_UNAVAILABLE' }; }
      }
      // Turso is shared by local and hosted instances. Their SQLite files
      // need not be the same. Hold every lease through all publications.
      for (const id of [...leaseTargets].sort((a, b) => a === 'turso' ? -1 : b === 'turso' ? 1 : a.localeCompare(b))) {
        if (openErrors.has(id)) continue;
        const db = id === activeId ? activeDb : opened.get(id).db;
        const holder = `sync:pid-${process.pid}:${randomUUID()}`;
        try {
          if (!await acquireRefreshLock(db, { holder })) {
            const error = new Error('A configured database is already refreshing.');
            error.code = 'REFRESH_IN_PROGRESS';
            throw error;
          }
          const heartbeat = setInterval(() => renewRefreshLock(db, holder).catch(() => {}), REFRESH_LOCK_HEARTBEAT_MS);
          heartbeat.unref?.();
          leaseStartedAt ??= performance.now();
          reservations.set(id, { db, holder, heartbeat });
        } catch (error) {
          if (error.code === 'REFRESH_IN_PROGRESS' || isLockContentionError(error)) {
            error.code = 'REFRESH_IN_PROGRESS';
            decision('deferred', 'shared-lease-contention');
            if (retry) sync.pending = { ...retry, source: source.complete ? source : null,
              dueAt: Date.now() + getRefreshRetryDelayMs(retry.attempts) };
            if (!sync.pending?.source) await source.close();
            throw error;
          }
          if (!isTransportError(error)) { await source.close(); throw error; }
          openErrors.set(id, error);
          sync.targets[id] = { ...sync.targets[id], state: 'failed', reason: 'TARGET_UNAVAILABLE' };
        }
      }
    }
    // All automatic work, including delayed replay, is admitted here under
    // the shared lease. An optimistic stale decision is never authority to
    // start an acquisition or overwrite a newer committed source check.
    if (options.automatic && reservations.size) {
      const reachable = [];
      for (const [id, reservation] of reservations) {
        try {
          const cache = await getCacheStatus(reservation.db, { ttlHours });
          reachable.push({ id, db: reservation.db, cache });
          sync.targets[id] = { ...sync.targets[id], state: cache.fresh ? 'current' : 'due',
            lastSuccessAt: cache.lastSuccessAt, observations: cache.observations, rowsUpserted: 0, sourceRequests: 0 };
        } catch (error) {
          if (!isTransportError(error)) throw error;
          openErrors.set(id, error);
        }
      }
      const fresh = reachable.filter(item => item.cache.fresh && item.cache.paginationVerified).sort((a, b) =>
        String(b.cache.lastSuccessAt).localeCompare(String(a.cache.lastSuccessAt)) || (a.id === 'turso' ? -1 : 1));
      const superseded = cachedReplay && fresh.some(item => item.cache.lastSuccessAt > cachedProof.checkedAt ||
        (item.cache.lastSuccessAt === cachedProof.checkedAt && item.cache.sourceCheckId !== cachedProof.id));
      if (superseded) {
        await source.close();
        source = createSharedSource(request.indicators);
        requestsAtStart = 0;
        refreshServingAfterPeer = !requestedTargets.includes(activeId);
        targets = [...new Set([...requestedTargets, ...leaseTargets])];
      }
      const finishMaintenance = async (reason, summary = null, rejections = []) => {
        decision(summary ? 'peer-synchronization' : 'no-op', reason, rejections);
        sync.nextCheckAt = Date.now() + 60000;
        if (summary || reason === 'already-current') noteRefreshSuccess();
        await source.close();
        return { ...(summary ?? { status: 'success', synchronizationOnly: true }),
          synchronization: { ...getSynchronizationStatus(sync), sourceRequests: 0 } };
      };
      if (source === cachedReplay) {
        // An interrupted publication may reuse its still-current acquisition,
        // but never write another success run to an already-current target.
        targets = targets.filter(id => !reachable.some(item => item.id === id &&
          item.cache.sourceCheckId === cachedProof.id && item.cache.paginationVerified));
        if (!targets.length) return finishMaintenance('already-current');
        decision('staged-replay', 'validated-pending-acquisition');
      } else if (fresh.length) {
        if (reachable.length === 1) {
          return finishMaintenance('fresh-peer-unavailable');
        }
        const same = fresh.length === reachable.length && fresh.every(item =>
          item.cache.sourceCheckId === fresh[0].cache.sourceCheckId &&
          item.cache.lastSuccessAt === fresh[0].cache.lastSuccessAt &&
          item.cache.observations === fresh[0].cache.observations && item.cache.wbLastUpdated === fresh[0].cache.wbLastUpdated);
        if (same && !options.recoveryReason) return finishMaintenance('already-current');
        const rejections = [];
        for (const donor of fresh) {
          const recipient = reachable.find(item => item.id !== donor.id);
          const result = await reconcileCommittedPeer(donor.db, recipient.db, request, { recipientStatus: recipient.cache,
            donorId: donor.id, recipientId: recipient.id, reservation: reservations.get(recipient.id) });
          if (result.summary) {
            const summary = result.summary;
            sync.targets[recipient.id] = { state: 'current', lastSuccessAt: donor.cache.lastSuccessAt,
              observations: donor.cache.observations, vintage: donor.cache.wbLastUpdated, rowsUpserted: summary.rowsUpserted,
              rowsSkippedUnchanged: summary.rowsSkippedUnchanged, sourceRequests: 0 };
            if (recipient.id === activeId) activeProgress = lastProgress;
            return finishMaintenance('committed-acquisition-reconciled', recipient.id === activeId ? summary :
              { status: 'success', synchronizationOnly: true }, rejections);
          }
          rejections.push({ donor: donor.id, recipient: recipient.id, reason: result.reason });
        }
        // Catalog extras, scope extras or an interrupted copy will not be fixed
        // by requesting the same source again. Keep serving and retry safely.
        const deferred = rejections.find(item => ['RECIPIENT_CATALOG_INCOMPATIBLE','RECIPIENT_SCOPE_EXTRAS',
          'PEER_PUBLICATION_INCOMPLETE'].includes(item.reason));
        if (deferred) {
          sync.targets[deferred.recipient] = { ...sync.targets[deferred.recipient], state: 'deferred', reason: deferred.reason };
          options.onWarn?.({ message: `Peer synchronization deferred (${deferred.reason}).` });
          return finishMaintenance('peer-reconciliation-deferred', null, rejections);
        }
        // An early source acquisition requires an affirmative reason. An older
        // private SQLite is handled by the delta replay above; an incompatible
        // full source scope, invalid donor or divergent primary may require WDI.
        const exception = rejections.find(item => item.reason !== 'DONOR_OLDER_THAN_RECIPIENT');
        if (!exception) return finishMaintenance('peer-reconciliation-deferred', null, rejections);
        sourceReason = `recovery:${exception.reason}`;
        decision('source-acquisition', sourceReason, rejections);
      } else {
        sourceReason = reachable.every(item => item.cache.empty) ? 'initial-ingestion'
          : reachable.some(item => !item.cache.empty && !item.cache.paginationVerified) ? 'recovery:SOURCE_EVIDENCE_UNVERIFIED' : 'ttl-expired';
        decision('source-acquisition', sourceReason);
      }
    } else decision('source-acquisition', sourceReason);
    // For a new shared acquisition, the first store must respect the vintage
    // already committed by any other reachable target. Otherwise a lagging
    // store can publish a cached older WDI release before its peer rejects it.
    // Establish floors for every reachable target, including the first serving
    // store. It may reject a source response or fail early, and its committed
    // vintages must still protect every subsequent target receiving that source.
    if (source !== retry?.source && targets.length > 1) {
      for (const id of targets) {
        if (openErrors.has(id)) continue;
        const handle = id === activeId ? activeDb : opened.get(id)?.db;
        if (!handle) continue;
        try {
          const floors = await getRefreshVintageFloors(handle, request.indicators,
            validated.fetchedStartYear, validated.fetchedEndYear);
          for (const { metricKey, vintage } of floors) {
            if (vintage && (!vintageFloors.has(metricKey) || vintage > vintageFloors.get(metricKey))) vintageFloors.set(metricKey, vintage);
          }
        } catch (error) { openErrors.set(id, error); }
      }
    }
    for (const id of targets) {
      let remote = null;
      const isActive = id === activeId;
      const previous = sync.targets[id] ?? {};
      const requestsBeforeTarget = source.requests;
      if (isActive && refreshServingAfterPeer && !source.complete && !openErrors.has(requestedTargets[0])) continue;
      // A shared candidate below the jointly established vintage floor is
      // invalid for every target. Retrying its database comparison/publication
      // cannot help and would create redundant failed-run writes.
      if (sourceVintageDeferred) {
        failed.push(id);
        sync.targets[id] = { ...previous, state: 'deferred', reason: 'SOURCE_VINTAGE_DEFERRED' };
        continue;
      }
      sync.targets[id] = { ...previous, state: 'refreshing', attemptedAt: new Date().toISOString() };
      try {
        if (openErrors.has(id)) throw openErrors.get(id);
        remote = isActive ? null : (opened.get(id) ?? (options.preparedTarget?.id === id ? options.preparedTarget : await sync.open(id)));
        const handle = isActive ? activeDb : remote?.db;
        if (!handle) throw new Error('Configured synchronization target is unavailable.');
        if (retry && !retry.source && requestedTargets.includes(id)) {
          const cache = await getCacheStatus(handle);
          if (cache.fresh && new Date(cache.lastSuccessAt).getTime() >= startedAt) {
            sync.targets[id] = { ...previous, state: 'current', lastSuccessAt: cache.lastSuccessAt, observations: cache.observations };
            continue;
          }
        }
        const summary = await refreshDatabase({ ...options, ...request, db: handle,
          sourceReplay: source, vintageFloors, heldLock: reservations.get(id), databaseTarget: id,
          sourceReason, sourceServingProvider: activeId, trigger: source.proof ? 'sync' : (options.trigger ?? 'manual') });
        if (isActive) { activeSummary = summary; activeProgress = lastProgress; }
        if (summary.status !== 'success') {
          retryNotBeforeMs = Math.max(retryNotBeforeMs, summary.timing?.retryNotBeforeMs ?? 0);
          failed.push(id);
          reusable = false;
          sync.targets[id] = { ...previous, state: 'partial', reason: 'SOURCE_INCOMPLETE' };
          continue;
        }
        if (isActive) noteRefreshSuccess();
        // Read this target's committed timestamp; never infer it from an
        // attempted fetch or from the other database's successful publication.
        let committed = null;
        try { committed = await getCacheStatus(handle); } catch { /* commit succeeded, status read unavailable */ }
        sync.targets[id] = { state: 'current', lastSuccessAt: committed?.lastSuccessAt ?? null,
          observations: committed?.observations ?? null, vintage: summary.wbLastUpdated, rowsUpserted: summary.rowsUpserted,
          rowsSkippedUnchanged: summary.rowsSkippedUnchanged, sourceRequests: source.requests - requestsBeforeTarget };
      } catch (error) {
        retryNotBeforeMs = Math.max(retryNotBeforeMs, error.retryNotBeforeMs ?? 0);
        failed.push(id);
        if (error.code === 'SOURCE_VINTAGE_DEFERRED') sourceVintageDeferred = true;
        if (error instanceof WorldBankPayloadError || error.code === 'PUBLICATION_OUTCOME_UNKNOWN') reusable = false;
        sync.targets[id] = { ...previous, state: error.code === 'REFRESH_IN_PROGRESS' ? 'busy' : error.code === 'SOURCE_VINTAGE_DEFERRED' ? 'deferred' : 'failed',
          reason: error.code === 'PUBLICATION_OUTCOME_UNKNOWN' ? 'COMMIT_UNVERIFIED'
            : error.code === 'SOURCE_VINTAGE_DEFERRED' ? 'SOURCE_VINTAGE_DEFERRED'
            : error.code === 'SQLITE_PERSISTENCE_UNVERIFIED' ? error.code : 'TARGET_REFRESH_FAILED' };
        if (isActive) { activeError = error; activeProgress = lastProgress; }
        else options.onWarn?.({ message: `Synchronization to ${id} will be retried.` });
      } finally {
        if (remote) opened.set(id, remote);
      }
    }
    if (failed.length) {
      const attempts = (retry?.attempts ?? 0) + 1;
      const keep = reusable && source.complete;
      sync.pending = { ids: failed, request, source: keep ? source : null, startedAt,
        attempts, retryNotBeforeMs, dueAt: Math.max(retryNotBeforeMs, Date.now() + getRefreshRetryDelayMs(attempts - 1)) };
      if (!keep) await source.close();
    } else await source.close();
    sync.nextCheckAt = !failed.length && options.automatic ? Date.now() + 60000 : 0;
    if (activeError) {
      activeError.synchronization = { ...getSynchronizationStatus(sync), sourceRequests: source.requests - requestsAtStart };
      throw activeError;
    }
    return { ...(activeSummary ?? { status: failed.length ? 'partial' : 'success', synchronizationOnly: true }),
      synchronization: { ...getSynchronizationStatus(sync), sourceRequests: source.requests - requestsAtStart } };
  } finally {
    for (const id of [...reservations.keys()]) await releaseReservation(id);
    if (leaseStartedAt !== null && sync.decision) sync.decision.leaseHeldMs = Math.round(performance.now() - leaseStartedAt);
    for (const remote of opened.values()) { try { await remote.close?.(); } catch {} }
    // The serving database's status must not show the peer's run ID or
    // progress ledger. Peer state is reported in the synchronization block.
    lastProgress = activeProgress;
  }
}

async function refreshDatabase(options = {}) {
  const { requestedStartYear, requestedEndYear, fetchedStartYear, fetchedEndYear, metricKeys } = validateRefreshRequest(options);
  // Phase 8D: bounded inline retries for transient TRANSPORT failures only
  // (e.g. Turso/Hrana HTTP-layer blips mid-refresh). Each attempt is a full,
  // independent refresh: the previous attempt always failed definitively and
  // cleaned its attempt in `finally` (O7 rolled back), so a
  // retry starts from a clean slate — never from the middle of a broken
  // transaction. Validation, auth, World Bank semantic and integrity errors
  // never retry (see isTransportError). The existing retry ladder still
  // applies afterwards if all inline attempts fail: no multiplication,
  // because the ladder fires once per failed refreshData() call.
  const transportDelays = refreshTransportRetryDelays();
  for (let attempt = 0; ; attempt += 1) {
  // Same-tick visibility: mark the attempt synchronously so a concurrent
  // caller in this process observes it immediately (the atomic SQLite lock
  // below remains the cross-process authority). Reaching past this point
  // proves no in-process refresh was flagged, so if lock acquisition fails
  // the mark below is ours alone to clear.
  refreshInProgress = true;
  const previousProgress = lastProgress;
  // Publish the initial progress synchronously on entry (stage 'starting'):
  // status polling must observe a refresh the same tick it starts, never
  // gated on the first database round-trip. Detail fields available without
  // I/O go here; run-bound fields join as the refresh proceeds.
  lastProgress = {
    stage: 'starting',
    startedAt: new Date().toISOString(),
    trigger: options.trigger ?? 'manual',
    databaseTarget: options.databaseTarget,
    requestedStartYear, requestedEndYear, fetchedStartYear, fetchedEndYear,
    // Phase 8B: per-indicator execution ledger for the progress UI.
    // In-memory only (never a database write): each entry records what the
    // refresh loop actually did — published (rows rewritten), unchanged
    // (O10 proved identical, zero writes), or failed (error message).
    // Execution progress, NOT publication state: on rollback nothing here
    // was published. Reset on every attempt; survives completion so the UI
    // can render the final checklist without extra polling.
    metricKeys,
    // Display labels for every requested key (including not-yet-attempted
    // ones, which never get a step entry). Registry display metadata only.
    labels: Object.fromEntries(
      metricKeys.map((k) => [
        k,
        METRICS[k]?.label ?? k,
      ]),
    ),
    steps: [],
  };

  const db = options.db ?? getDb();
  const reservation = options.heldLock;
  const holder = reservation?.holder ?? `${options.trigger ?? 'manual'}:pid-${process.pid}:${randomUUID()}`;

  // Cross-process authority: exactly one acquirer wins the atomic UPDATE.
  // Phase 8E: lock acquisition lives INSIDE the attempt try below so a
  // transport failure here flows through the same bounded inline-retry +
  // finally-release path as any other transport error (previously the throw
  // escaped before the try, leaking the in-process flag and skipping the
  // retry). Genuine contention still surfaces as REFRESH_IN_PROGRESS, which
  // never retries. The finally releases only when dbLockHeld is true, so a
  // contention rejection can never release another holder's lock.
  let dbLockHeld = false;
  let heartbeat = null;
  const trigger = options.trigger ?? 'manual';
  let localSourceReason = options.sourceReason ?? (options.recoveryReason ? `recovery:${options.recoveryReason}` : trigger);
  const attemptStarted = performance.now();
  let sourceRequests = 0;
  let sourceHttpMs = 0;
  let sourceBackoffMs = 0;
  let sourceAcquisitionMs = 0;
  let comparisonReadMs = 0;
  let provenanceRowsUpdated = 0;
  let sourceVintageRechecks = 0;
  let retryNotBeforeMs = 0;
  // Bound the complete acquisition without shortening a configured request's
  // per-attempt timeout or retry budget. Normally the limit is ten minutes.
  const deadlineAt = options.sourceDeadlineAt ?? attemptStarted + Math.max(600_000,
    config.worldBank.timeoutMs * (config.worldBank.maxRetries + 1) * 3);
  let publicationStarted = null;
  const onSourceTiming = event => {
    sourceHttpMs += event.httpMs ?? 0;
    sourceBackoffMs += event.backoffMs ?? 0;
  };
  const timedSource = async load => {
    const start = performance.now();
    try { return await load(); }
    finally { sourceAcquisitionMs += performance.now() - start; }
  };
  const onSourceRetry = ({ attempt, maxRetries, waitMs, error }) => {
    lastProgress = { ...lastProgress, sourceRetry: { attempt, maxRetries, waitMs,
      reason: error?.timeout ? 'source_timeout' : 'source_temporarily_unavailable' } };
  };
  const timing = () => ({ sourceRequests, sourceVintageRechecks, retryNotBeforeMs, provenanceRowsUpdated,
    sourceHttpMs: Math.round(sourceHttpMs), sourceBackoffMs: Math.round(sourceBackoffMs),
    sourceAcquisitionMs: Math.round(sourceAcquisitionMs), comparisonReadMs: Math.round(comparisonReadMs),
    preparationMs: Math.round((publicationStarted ?? performance.now()) - attemptStarted),
    publicationMs: publicationStarted === null ? 0 : Math.round(performance.now() - publicationStarted),
    elapsedMs: Math.round(performance.now() - attemptStarted) });

  const totals = {
    countriesRows: 0,
    rowsRetrieved: 0,
    rowsWithValue: 0,
    rowsUpserted: 0,
    rowsSkippedUnchanged: 0,
    rowsNullSkipped: 0,
    rowsNonFiniteSkipped: 0,
    rowsInvalidYear: 0,
    rowsAggregateExcluded: 0,
    rowsAggregateStored: 0,
    rowsBlankIso3Skipped: 0,
    rowsUnknownCountry: 0,
    pagesFetched: 0,
    requests: 0,
  };
  const perIndicator = [];
  const yearStats = [];
  let wbLastUpdated = null;
  let runId = null;
  let universeSnapshot = null;
  let eligibleUniverseSize = 0;
  let aggregateUniverseSize = 0;
  let countriesRows = 0;

  // EVERYTHING that can fail - including creating the fetch_runs row - happens
  // inside this try, so the `finally` below always releases the refresh lock.
  // Regression: the lock used to be acquired before the try and could stay stuck
  // forever when startFetchRun() threw.
  //
  // PUBLISH INVARIANT (Phase 6C O7): all dataset writes happen inside ONE
  // outer transaction spanning the per-indicator loop below. fetch_runs rows
  // and ingest_year_stats for non-published attempts are audit history
  // (written outside the transaction) and must survive failures. A failed or
  // partial refresh therefore cannot publish a mixed dataset: the outer
  // transaction rolls back and the previous dataset stays exactly as it was.
  // Set when the catch below schedules another attempt (cleared per attempt).
  let pendingRetryDelay = null;
  // Phase 8O per-attempt temp staging directory (null until the first
  // changed indicator spills; always cleaned in the finally below).
  let stagingDir = null;
  try {
    // (Attempt flag and initial 'starting' progress were published
    // synchronously on entry, above.)
    try {
      dbLockHeld = reservation ? await renewRefreshLock(db, holder) : await acquireRefreshLock(db, { holder });
    } catch (lockError) {
      if (isTransportError(lockError)) throw lockError;
      dbLockHeld = false;
    }
    if (!dbLockHeld) {
      let lockedBy = null;
      try {
        lockedBy = await refreshLockStatus(db);
      } catch {
        lockedBy = null;
      }
      const contention = new Error('A World Bank data refresh is already in progress.');
      contention.code = 'REFRESH_IN_PROGRESS';
      contention.lockedBy = lockedBy;
      throw contention;
    }
    if (!reservation) {
      heartbeat = setInterval(() => { renewRefreshLock(db, holder).catch(() => {}); }, REFRESH_LOCK_HEARTBEAT_MS);
      heartbeat.unref?.();
    }

    // Single-store automatic callers also recheck the committed freshness
    // clock under the database lease. A competing instance may have completed
    // its check between the optimistic TTL read and this lock acquisition.
    if (options.automatic && !options.sourceReplay && !options.recoveryReason) {
      const cache = await getCacheStatus(db, { ttlHours: options.ttlHours });
      if (cache.fresh) {
        lastProgress = previousProgress;
        return { status: 'success', synchronizationOnly: true, rowsUpserted: 0, sourceRequests: 0 };
      }
      localSourceReason = cache.empty ? 'initial-ingestion' : cache.paginationVerified ? 'ttl-expired' : 'recovery:SOURCE_EVIDENCE_UNVERIFIED';
    }

    runId = await startFetchRun(db, {
      trigger,
      endpoint: options.peerEvidence ? null : config.worldBank.baseUrl,
      requestedStartYear,
      requestedEndYear,
      fetchedStartYear,
      fetchedEndYear,
      indicators: metricKeys.map((k) => METRICS[k].indicatorCode),
    });
    // Associate the held SQLite lock with the real run id (P7). A failure
    // here flows through the generic catch below: the run is marked failed
    // and the lock is released; nothing staged has been published.
    if (!await setRefreshLockRunId(db, runId, holder)) {
      const error = new Error('The refresh lock was lost before acquisition.'); error.code = 'REFRESH_IN_PROGRESS'; throw error;
    }

    lastProgress = { ...lastProgress, stage: 'country-metadata', runId };
    const fetchMetadata = () => timedSource(() => fetchCountryMetadataPayload({
      onProgress: (p) => options.onProgress?.({ stage: 'country-metadata', ...p }),
      onAttempt: () => { sourceRequests += 1; options.sourceReplay?.recordAttempt(); },
      onRetry: onSourceRetry,
      onTiming: onSourceTiming,
      deadlineAt,
    }));
    const meta = options.sourceReplay ? await options.sourceReplay.countries(fetchMetadata) : await fetchMetadata();
    countriesRows = meta.countries.length;
    wbLastUpdated = meta.lastUpdated;

    const { eligibleIso3Set, aggregateIso3Set } = createUniverseIndex(meta.universe);
    const economyIds = new Map(meta.countries.map((row) => [row.id, row.iso2]));
    const eligibleSourceIds = new Set(meta.universe.eligible.flatMap((row) => [row.id, row.iso2]).filter(Boolean));
    eligibleUniverseSize = eligibleIso3Set.size;
    aggregateUniverseSize = aggregateIso3Set.size;

    // Snapshot the universe this run ranked against. It is stored on the run so a
    // later run can show the ACTUAL added/removed entities (spec CASE B) instead
    // of speculating about why a historical total changed.
    universeSnapshot = options.peerSnapshot ?? {
      capturedAt: new Date().toISOString(),
      wbLastUpdated: meta.lastUpdated,
      eligibleCount: meta.universe.eligibleCount,
      aggregateCount: meta.universe.aggregateCount,
      eligibleIds: [...eligibleIso3Set].sort(),
      aggregateIds: [...aggregateIso3Set].sort(),
    };

    lastProgress = {
      ...lastProgress,
      stage: 'indicators',
      eligibleUniverse: meta.universe.eligibleCount,
      aggregateUniverse: meta.universe.aggregateCount,
    };

    // Phase 8O — ACQUISITION (no transaction open): per-indicator
    // fetch → validate → O10 compare → release-or-spill. Peak memory is a
    // single indicator: unchanged payloads are released outright, changed
    // payloads are spilled to temp staging files and released. No live
    // table is touched here, so a failure cannot publish a partial mix by
    // construction. All reads are autocommit; the single-writer refresh
    // lock is held throughout, so the O10 evidence cannot change under us
    // before publication.
    //
    // PUBLISH INVARIANT (O7): all dataset writes happen inside ONE short
    // publish transaction below (DB writes only, zero network I/O), so it
    // opens, writes, and commits before Turso can invalidate its
    // server-side statement/transaction state. fetch_runs rows and
    // ingest_year_stats for non-published attempts are audit history
    // (written outside the transaction) and must survive failures. A failed
    // or partial refresh therefore publishes nothing and the previous
    // dataset stays exactly as it was.
    lastProgress = { ...lastProgress, stage: 'indicators' };
    totals.countriesRows = countriesRows;
    // Phase 7D-2: country metadata is rewritten only when it actually
    // differs. The staged payload is compared against stored rows with the
    // exact publish normalization; a skip leaves every byte untouched
    // (extra stored entities are left in place by both paths — the upsert
    // never deletes). totals.countriesRows keeps counting staged rows.
    // The outcome (written vs skipped) drives content_version below: a
    // metadata-only change is still a content change for every
    // version-keyed consumer (years universe, aggregate typing).
    const catalog = await getRefreshCatalog(db);
    const storedCountries = catalog.countries;
    const existingIndicators = new Map(catalog.indicators.map(indicator => [indicator.metric_key, indicator]));
    const countryDelta = changedCountryMetadata(storedCountries, meta.countries) ?? meta.countries;
    const metadataChanged = countryDelta.length > 0;
    meta.countries = metadataChanged ? countryDelta : EMPTY_RELEASED_ROWS;
    let succeededCount = 0;
    // Phase 7B/7D: true once this attempt staged observation rewrites
    // (contentChanged) or country metadata changes (metadataChanged).
    // Either one advances content_version exactly once: value mutations
    // with a stable row count still advance it, while a fully-unchanged
    // attempt provably leaves every byte untouched. Metadata counts as
    // content because version-keyed consumers (years universe, aggregate
    // typing) depend on flags and membership, not just observation rows.
    let contentChanged = false;
    // Changed-indicator publish plans, in request order. Each holds a temp
    // staging file path (rows on disk) plus tiny indicator metadata —
    // never the staged rows themselves, so memory stays bounded no matter
    // how many indicators changed.
    const changedPlans = [];
    // Metadata-only provenance plans (value-identical payloads whose stored
    // rows still carry an older upstream release stamp). Each holds the
    // indicator id and the new stamp; the rows themselves stay untouched
    // except for their provenance column, which is advanced inside the same
    // atomic publish transaction.
    const provenancePlans = [];
    const indicatorMetadataPlans = [];
    for (const metricKey of metricKeys) {
        lastProgress = { ...lastProgress, stage: `indicator:${metricKey}`, sourceRetry: null };
        const existingIndicator = existingIndicators.get(metricKey);
        const compareStarted = performance.now();
        const stored = existingIndicator ? await getObservationsForCompare(db, existingIndicator.id,
          fetchedStartYear, fetchedEndYear, { ordered: false }) : [];
        comparisonReadMs += performance.now() - compareStarted;
        const storedVintages = collectStoredVintages(stored);
        const newestStoredVintage = [storedVintages.stamps.at(-1), options.vintageFloors?.get(metricKey)]
          .filter(Boolean).sort().at(-1);
        const olderSource = result => newestStoredVintage && (!result.lastUpdated || result.lastUpdated < newestStoredVintage);

        // A single indicator failing must not discard the others; the
        // failure is recorded and publication is refused unless EVERY
        // requested indicator succeeded (the partial branch below records
        // the attempt without publishing anything).
        let result = null;
        try {
          const acquire = () => timedSource(() => fetchIndicatorPayload(
            metricKey,
            fetchedStartYear,
            fetchedEndYear,
            { eligibleIso3Set, aggregateIso3Set, economyIds, eligibleSourceIds },
            {
              onProgress: (p) => options.onProgress?.({ stage: `indicator:${metricKey}`, ...p }),
              onWarn: (w) => options.onWarn?.(w),
              onAttempt: () => { sourceRequests += 1; options.sourceReplay?.recordAttempt(); },
              onRetry: onSourceRetry,
              onTiming: onSourceTiming,
              deadlineAt,
            },
          ));
          const load = async () => {
            const first = await acquire();
            if (!olderSource(first)) return first;
            // A stale intermediary response can be transient. Retry this
            // indicator once before accepting or rejecting the shared candidate.
            sourceVintageRechecks += 1;
            options.onWarn?.({ message: `Rechecking older World Bank source vintage for ${metricKey}.` });
            return acquire();
          };
          result = options.sourceReplay ? await options.sourceReplay.indicator(metricKey, load) : await load();
        } catch (indicatorError) {
          retryNotBeforeMs = Math.max(retryNotBeforeMs, indicatorError.retryNotBeforeMs ?? 0);
          perIndicator.push({
            metricKey,
            indicatorCode: METRICS[metricKey].indicatorCode,
            error: indicatorError.message,
          });
          recordStep(metricKey, 'failed', { error: indicatorError.message });
          options.onWarn?.({
            message: `Indicator ${metricKey} failed: ${indicatorError.message}`,
          });
          if (indicatorError.code === 'SOURCE_ACQUISITION_DEADLINE' || indicatorError.retryNotBeforeMs > Date.now()) break;
          continue;
        }

        perIndicator.push(result);
        totals.rowsRetrieved += result.rowsRetrieved;
        totals.rowsWithValue += result.rowsWithValue;
        totals.rowsNullSkipped += result.rowsNullSkipped;
        totals.rowsNonFiniteSkipped += result.rowsNonFiniteSkipped;
        totals.rowsInvalidYear += result.rowsInvalidYear;
        totals.rowsAggregateExcluded += result.rowsAggregateExcluded;
        totals.rowsAggregateStored += result.rowsAggregateStored ?? 0;
        totals.rowsBlankIso3Skipped += result.rowsBlankIso3Skipped;
        totals.rowsUnknownCountry += result.rowsUnknownCountry;
        totals.pagesFetched += result.pagesFetched;
        totals.requests += result.requests;
        for (const entry of result.yearStats) {
          yearStats.push({
            metricKey,
            indicatorCode: result.indicatorCode,
            ...entry,
          });
        }
        if (result.lastUpdated && (!wbLastUpdated || result.lastUpdated > wbLastUpdated)) {
          wbLastUpdated = result.lastUpdated;
        }

        // Phase 6C O10: skip the delete+upsert writes when the staged payload
        // is proven element-identical to what is already stored. The run is
        // still a SUCCESS (freshness advances via finishFetchRun below); only
        // the redundant observation writes are omitted. rowsUpserted counts
        // rows physically written; rowsSkippedUnchanged counts rows proven
        // identical and left untouched.
        const indicatorMetadataChanged = !existingIndicator || existingIndicator.name !== result.indicatorName ||
          existingIndicator.unit !== result.indicatorUnit || existingIndicator.source !== result.indicatorSource ||
          existingIndicator.source_note !== result.indicatorSourceNote;
        if (olderSource(result)) {
          const error = new WorldBankPayloadError(`World Bank vintage is missing or older than the committed data for ${result.indicatorCode}.`);
          error.code = 'SOURCE_VINTAGE_DEFERRED';
          throw error;
        }
        let unchanged = false;
        let delta = null;
        if (existingIndicator) {
          if (existingIndicator.code !== result.indicatorCode) {
            throw new WorldBankPayloadError(`Committed indicator identity does not match ${result.indicatorCode}.`);
          }
          if (stored.some((row) => !economyIds.has(row.countryId))) {
            throw new WorldBankPayloadError(`World Bank country metadata no longer covers a committed observation for ${result.indicatorCode}.`);
          }
          const candidateKeys = options.preserveObservationKeys
            ? new Set(result.stagedRows.map((row) => `${row.countryId}:${row.year}`))
            : null;
          if (candidateKeys && stored.some((row) => !candidateKeys.has(`${row.countryId}:${row.year}`))) {
            throw new WorldBankPayloadError(`Recovery would remove a committed observation for ${result.indicatorCode}.`);
          }
          unchanged = isIndicatorPayloadUnchanged(stored, result.stagedRows);
          if (!unchanged) delta = observationDelta(stored, result.stagedRows);
        }
        if (unchanged) {
          if (indicatorMetadataChanged) {
            indicatorMetadataPlans.push(result);
            contentChanged = true;
          }
          result.skippedUnchanged = true;
          totals.rowsSkippedUnchanged += result.rowsUpserted;
          result.stagedRows = EMPTY_RELEASED_ROWS;
          // Provenance advance (metadata only): the ECONOMIC values are
          // identical, but the stored rows may still carry the PREVIOUS
          // release's `lastupdated`. Leaving them untouched would make the
          // dataset's derived vintage describe an older release than the one
          // just retrieved. The stamp is advanced by a targeted UPDATE inside
          // the atomic publish transaction (no value row is rewritten).
          const needsProvenanceAdvance = storedVintageNeedsAdvance(
            storedVintages,
            result.lastUpdated,
          );
          if (needsProvenanceAdvance && existingIndicator) {
            provenancePlans.push({
              metricKey,
              indicatorCode: result.indicatorCode,
              indicatorId: existingIndicator.id,
              wbLastUpdated: result.lastUpdated,
              rows: result.rowsUpserted,
            });
          }
          recordStep(metricKey, 'unchanged', { rows: result.rowsUpserted });
          succeededCount += 1;
          continue;
        }

        // Changed: spill the staged rows to the per-attempt temp staging
        // directory and release them immediately (O2) — the publish step
        // below replays the file one indicator at a time, so memory never
        // holds more than one indicator even when all twenty changed.
        // rowsUpserted counts rows a successful publish WILL write
        // (all-or-nothing: a failed publish records a failed run and writes
        // nothing). The 'published' ledger step is recorded only after the
        // publish transaction actually writes them.
        const changedRows = delta?.upserts ?? result.stagedRows;
        const removedRows = delta?.removals ?? [];
        totals.rowsSkippedUnchanged += delta?.unchanged ?? 0;
        result.rowsUpserted = changedRows.length;
        totals.rowsUpserted += result.rowsUpserted;
        contentChanged = true;
        if (!stagingDir) stagingDir = await createStagingDir(runId);
        const stagedFile = await spillStagedRows(stagingDir, metricKey, changedRows);
        const removedFile = await spillStagedRows(stagingDir, `${metricKey}-removed`, removedRows);
        changedPlans.push({
          metricKey,
          indicatorCode: result.indicatorCode,
          indicatorName: result.indicatorName,
          indicatorUnit: result.indicatorUnit,
          indicatorSource: result.indicatorSource,
          indicatorSourceNote: result.indicatorSourceNote,
          indicatorId: existingIndicator?.id ?? null,
          indicatorMetadataChanged,
          provenanceChanges: delta?.provenanceChanges ?? 0,
          wbLastUpdated: result.lastUpdated,
          stagedFile,
          removedFile,
          rows: result.rowsUpserted,
        });
        result.stagedRows = EMPTY_RELEASED_ROWS;
        succeededCount += 1;
      }

      const failedMetrics = perIndicator.filter((r) => r.error);
      if (succeededCount === 0) {
        throw new Error(
          `Every indicator failed during ingestion: ${perIndicator
            .map((r) => `${r.metricKey}: ${r.error}`)
            .join(' | ')}`,
        );
      }

      if (failedMetrics.length > 0) {
        // PARTIAL refresh: some indicators failed during acquisition, so
        // nothing is published at all (the publish transaction below never
        // opens) — identical observable outcome to the pre-8O rollback.
        // The attempt is recorded exactly as before: per-indicator
        // failures, no live-table changes, previous dataset intact,
        // last-success freshness unmoved.
        const failureSummary =
          `Partial refresh: ${succeededCount} of ${perIndicator.length} indicators staged; ` +
          `failures: ${failedMetrics.map((r) => `${r.metricKey}: ${r.error}`).join(' | ')}`;
        const plannedRowsUpserted = totals.rowsUpserted;
        totals.rowsUpserted = 0;
        lastProgress = { ...lastProgress, stage: 'partial', outcome: retryNotBeforeMs || failedMetrics.some(item => item.error.includes('acquisition window expired')) ? 'source_deferred' : 'source_partial',
          failurePhase: 'source', timing: { ...timing(), plannedRowsUpserted } };
        await upsertIngestYearStats(db, runId, yearStats);
        await finishFetchRun(db, runId, {
          status: 'partial',
          wbLastUpdated,
          universeSnapshot,
          errorMessage: failureSummary,
          ...totals,
          // Phase 8E: persisted terminal summary rides the existing UPDATE.
          progressSummary: buildFinalProgressSummary({ stage: 'partial', status: 'partial', trigger }),
        });
        const partialSummary = {
          status: 'partial',
          runId,
          trigger,
          requestedStartYear,
          requestedEndYear,
          fetchedStartYear,
          fetchedEndYear,
          wbLastUpdated,
          eligibleUniverse: eligibleUniverseSize,
          aggregateUniverse: aggregateUniverseSize,
          universeSnapshot,
          yearStats,
          errorMessage: failureSummary,
          ...totals,
          sourceRequests, timing: lastProgress.timing,
          perIndicator: perIndicator.map(item => item.error ? item : { ...item, plannedRowsUpserted: item.rowsUpserted, rowsUpserted: 0 }),
        };
        lastProgress = { ...lastProgress, stage: 'complete', summary: partialSummary };
        return partialSummary;
      }

      const origin = { servingProvider: options.sourceServingProvider ?? options.databaseTarget ?? null,
        acquisitionTarget: options.databaseTarget ?? null, reason: localSourceReason };
      const sourceCheck = options.sourceReplay ? options.sourceReplay.evidence(perIndicator, origin) : acquisitionProof(perIndicator, sourceRequests, origin);
      // Phase 8O — PUBLICATION: ONE short atomic transaction with DB writes
      // only. No World Bank fetch, no network wait, no idle gap between
      // statements: it opens, writes, and commits back-to-back, so Turso's
      // server-side transaction/statement state stays valid. Spilled rows
      // stream back one indicator at a time (bounded memory, O2 intact).
      lastProgress = { ...lastProgress, stage: 'publishing', sourceRetry: null };
      if (!await renewRefreshLock(db, holder)) {
        const error = new Error('The refresh lock was lost before publication.'); error.code = 'REFRESH_IN_PROGRESS'; throw error;
      }
      publicationStarted = performance.now();
      await transaction(db, async (tx) => {
        if (metadataChanged) {
          await upsertCountriesInner(tx, meta.countries);
        }
        // Countries are published (or were proven identical above); the
        // staged copy is now provably unneeded.
        meta.countries = EMPTY_RELEASED_ROWS;
        for (const plan of indicatorMetadataPlans) {
          await upsertIndicatorInner(tx, {
            ...METRICS[plan.metricKey],
            name: plan.indicatorName,
            unit: plan.indicatorUnit,
            source: plan.indicatorSource,
            sourceNote: plan.indicatorSourceNote,
          });
        }
        for (const plan of changedPlans) {
          const stagedRows = await readSpilledRows(plan.stagedFile);
          if (plan.indicatorMetadataChanged) {
            await upsertIndicatorInner(tx, {
              ...METRICS[plan.metricKey],
              name: plan.indicatorName,
              unit: plan.indicatorUnit,
              source: plan.indicatorSource,
              sourceNote: plan.indicatorSourceNote,
            });
          }
          const indicatorId = plan.indicatorId ?? (await getIndicatorByMetricKey(tx, plan.metricKey)).id;
          const removedRows = await readSpilledRows(plan.removedFile);
          await deleteObservationKeysInner(tx, indicatorId, removedRows);
          await upsertObservationsInner(tx, stagedRows, (row) => ({ ...row, indicatorId }), observationTransportBatchRows(db));
          // The economic delta can coexist with a release-stamp advance. Apply
          // the latter to the retained observations in place, after actual
          // insertions/revisions/removals, so their economic write times survive.
          const provenanceChanged = plan.provenanceChanges > 0 ? await updateObservationsProvenanceInner(
            tx, indicatorId, fetchedStartYear, fetchedEndYear, plan.wbLastUpdated) : 0;
          provenanceRowsUpdated += provenanceChanged;
          recordStep(plan.metricKey, 'published', { rows: plan.rows, ...(provenanceChanged ? { provenanceUpdated: true } : {}) });
        }
        // Metadata-only provenance advance for value-identical indicators whose
        // stored rows still carry an older upstream release stamp. Only the
        // `wb_last_updated` column is rewritten: no economic value and no
        // value_raw is touched, and `fetched_at` deliberately stays at the
        // moment the DATA was last written, so "last data change" remains a
        // truthful signal. Runs inside this same transaction: a failed
        // refresh can never publish a partial provenance advance.
        for (const plan of provenancePlans) {
          const changed = await updateObservationsProvenanceInner(
            tx,
            plan.indicatorId,
            fetchedStartYear,
            fetchedEndYear,
            plan.wbLastUpdated,
          );
          if (changed > 0) {
            provenanceRowsUpdated += changed;
            contentChanged = true;
            recordStep(plan.metricKey, 'unchanged', {
              rows: plan.rows,
              provenanceUpdated: true,
            });
          }
        }
        await upsertIngestYearStatsInner(tx, runId, yearStats);
        // Phase 7B dataset_state: maintained INSIDE the same atomic publish
        // transaction, so observations and metadata commit or roll back
        // together — a partial/failed attempt can never leave a half-updated
        // row behind. A content change (observations rewritten OR country
        // metadata rewritten OR a provenance stamp advanced) recomputes the
        // exact scan-derived values (rare: only on real change) and advances
        // content_version exactly once; an all-unchanged attempt leaves every
        // field untouched (freshness still advances via the success run
        // below). A missing row (legacy database) is bootstrapped once,
        // starting at content_version 1.
        //
        // The recomputed vintage comes from a DIRECT scan of the observations
        // table (computeDatasetState -> scanMaxWbLastUpdated), never from the
        // cached row: deriving this field from the cache that holds it would
        // freeze the reported vintage across upstream releases.
        {
          const previous = await getDatasetState(tx);
          if (contentChanged || metadataChanged || !previous) {
            const computed = await computeDatasetState(tx);
            await upsertDatasetStateInner(tx, {
              ...computed,
              contentVersion: (previous?.contentVersion ?? 0) + 1,
              integrityVerifiedContentVersion: null,
              updatedRunId: runId,
            });
          }
        }
        lastProgress = { ...lastProgress, timing: timing() };
        await finishFetchRun(tx, runId, {
          status: 'success',
          wbLastUpdated,
          universeSnapshot,
          ...totals,
          // Phase 8E: persisted terminal summary rides the existing UPDATE.
          progressSummary: { ...buildFinalProgressSummary({ stage: 'complete', status: 'success', trigger }), sourceCheck,
            ...(options.peerEvidence ? { peer: options.peerEvidence } : {}) },
        });
      }, {
        confirmCommit: async () => {
          const status = await getFetchRunStatus(db, runId);
          if (status === 'success') return true;
          throw new Error('Publication run status is unavailable.');
        },
      });

    const summary = {
      status: 'success',
      runId,
      trigger,
      requestedStartYear,
      requestedEndYear,
      fetchedStartYear,
      fetchedEndYear,
      wbLastUpdated,
      eligibleUniverse: eligibleUniverseSize,
      aggregateUniverse: aggregateUniverseSize,
      universeSnapshot,
      yearStats,
      ...totals,
      sourceRequests, timing: timing(),
      perIndicator,
    };
    lastProgress = { ...lastProgress, stage: 'complete', summary };
    // Any fully successful refresh/check ends the stale state: the
    // consecutive-failure chain resets and no retry is needed — including an
    // all-unchanged success (zero writes still renews lastSuccessAt via the
    // success run recorded above, so the 24h TTL restarts here).
    return summary;
  } catch (error) {
    retryNotBeforeMs = Math.max(retryNotBeforeMs, error.retryNotBeforeMs ?? 0);
    if (retryNotBeforeMs) error.retryNotBeforeMs = retryNotBeforeMs;
    const previousStage = lastProgress.stage;
    const sourceDeferred = ['SOURCE_VINTAGE_DEFERRED', 'SOURCE_ACQUISITION_DEADLINE'].includes(error.code) || retryNotBeforeMs > 0;
    const sourceFailure = sourceDeferred || error instanceof WorldBankPayloadError || previousStage === 'country-metadata' ||
      (!isTransportError(error) && perIndicator.some(item => item.error));
    const outcome = error.code === 'PUBLICATION_OUTCOME_UNKNOWN' ? 'publication_unverified' : publicationStarted !== null ? 'publication_failed'
      : sourceDeferred ? 'source_deferred' : sourceFailure ? 'source_failed' : trigger === 'sync' ? 'synchronization_failed' : 'database_failed';
    if (previousStage?.startsWith('indicator:')) {
      const key = previousStage.slice('indicator:'.length);
      if (!lastProgress.steps?.some(step => step.metricKey === key)) recordStep(key, 'failed', { error: error.message });
    }
    lastProgress = { ...lastProgress, stage: 'failed', outcome, failurePhase: publicationStarted !== null ? 'publication' : sourceFailure ? 'source' : 'database',
      error: error.message, timing: { ...timing(), provenanceRowsUpdated: 0, plannedProvenanceRowsUpdated: provenanceRowsUpdated, plannedRowsUpserted: totals.rowsUpserted } };

    // A known failure never replaces the committed data. If commit could
    // not be verified, keep the ledger intact and report that uncertainty.
    const outcomeUnknown = error.code === 'PUBLICATION_OUTCOME_UNKNOWN';
    error.datasetPreserved = outcomeUnknown ? null : true;
    error.datasetRestored = outcomeUnknown ? null : true;

    if (runId !== null && !outcomeUnknown) {
      // Recording the failure must never mask the original error.
      try {
        await upsertIngestYearStats(db, runId, yearStats);
      } catch (statsError) {
        options.onWarn?.({ message: `Could not record per-year counters: ${statsError.message}` });
      }
      try {
        await finishFetchRun(db, runId, {
          status: 'failed',
          wbLastUpdated,
          universeSnapshot,
          errorMessage: error.message,
          ...totals,
          rowsUpserted: 0,
          // Phase 8E: persisted terminal summary rides the existing UPDATE.
          progressSummary: buildFinalProgressSummary({ stage: 'failed', status: 'failed', trigger }),
        });
      } catch (recordError) {
        options.onWarn?.({ message: `Could not record the failed run: ${recordError.message}` });
      }
    }

    // Phase 8D diagnostic (no semantic change): name the progress stage the
    // attempt died in, so background-failure logs identify it without
    // guessing. The recorded fetch_runs message above keeps the original
    // error text verbatim.
    if (error && typeof error === 'object' && error.refreshStage == null) {
      error.refreshStage = lastProgress?.stage ?? null;
    }

    // Phase 8D inline retry: transport-class failures get bounded fresh
    // attempts. The failed attempt is recorded above. A coordinator-held
    // lease stays reserved through the retry; standalone attempts release
    // their lease before the sleep. Anything else rethrows.
    if (!outcomeUnknown && isTransportError(error) && attempt < transportDelays.length) {
      const delay = transportDelays[attempt];
      options.onWarn?.({
        message:
          `Refresh attempt ${attempt + 1} failed with a transient transport error` +
          ` during ${error.refreshStage ?? 'unknown stage'} (${error.message}); ` +
          `retrying in ${delay} ms.`,
      });
      pendingRetryDelay = delay;
    } else {
      throw error;
    }
  } finally {
    // Clear the attempt flag and its own lease on every path. A supplied
    // coordinator lease is released by the coordinator after all attempts.
    // Release failures never mask the original ingest error.
    refreshInProgress = false;
    if (heartbeat) clearInterval(heartbeat);
    if (dbLockHeld && !reservation) {
      try {
        await releaseRefreshLock(db, holder);
      } catch {
        // Best effort; the stale row is recoverable via recoverRefreshLock().
      }
    }
    // Phase 8O: the per-attempt temp staging directory (if any) is removed
    // on every path — success, partial, failure, retry. Spilled rows are
    // replayed inside the publish above or never needed again.
    if (stagingDir) {
      try {
        await cleanupStagingDir(stagingDir);
      } catch {
        // Best effort; the OS reclaims tmp eventually.
      }
      stagingDir = null;
    }
  }
  // Reached only when retrying (success and partial returned above, other
  // failures rethrew). The next iteration re-initializes progress state,
  // confirms lock ownership and starts a completely fresh attempt.
  await sleepMs(pendingRetryDelay);
  }
}

/**
 * Ingest only when the database has no observations yet.
 * Used on boot so a fresh clone becomes usable without a manual step.
 */
export async function ensureDataPresent(db, options = {}) {
  const handle = db ?? getDb();
  const count = await countObservations(handle);
  if (count > 0) return { ingested: false, observations: count };

  // NOTE: db must be forwarded so callers with an explicit handle (tests,
  // embedded use) never ingest into the shared singleton by accident.
  const summary = await refreshData({ db: handle, ...options, trigger: options.trigger ?? 'boot', automatic: true });
  return { ingested: !summary.synchronizationOnly, observations: await countObservations(handle), summary };
}

async function maybeRefreshOtherTarget(db, options, ttlHours, activeStatus) {
  const sync = options.sync;
  if (!sync || sync.configured.size < 2 || !options.checkReplica) return { triggered: false, reason: 'fresh' };
  if (isRefreshInProgress() || sync.checking) return { triggered: false, reason: 'already-running' };
  if (sync.pending) {
    if (Date.now() < sync.pending.dueAt) { sync.decision = { mode: 'deferred', reason: 'sync-retry-scheduled' }; return { triggered: false, reason: 'sync-retry-scheduled' }; }
    refreshData({ db, sync, retryPending: true, automatic: true, ttlHours, trigger: 'ttl', onWarn: options.onWarn }).catch(() => {});
    return { triggered: true, reason: 'sync-retry' };
  }
  if (Date.now() < sync.nextCheckAt) return { triggered: false, reason: 'fresh' };
  const other = [...sync.configured].find(id => id !== sync.identify(db));
  if (!other) return { triggered: false, reason: 'fresh' };
  sync.checking = true;
  const revision = sync.revision;
  let peer = null;
  let transferred = false;
  try {
    peer = await sync.open(other);
    const status = await getCacheStatus(peer.db, { ttlHours });
    if (revision !== sync.revision || isRefreshInProgress()) return { triggered: false, reason: 'already-running' };
    sync.targets[other] = { ...sync.targets[other], state: status.refreshDue ? 'due' : 'current',
      lastSuccessAt: status.lastSuccessAt, observations: status.observations, rowsUpserted: 0, sourceRequests: 0 };
    const committedVintage = cache => cache.wbLastUpdated ?? (cache.lastRun?.status === 'success' ? cache.lastRun.wb_last_updated : null);
    const divergent = !status.refreshDue && (status.lastSuccessAt !== activeStatus.lastSuccessAt || status.sourceCheckId !== activeStatus.sourceCheckId ||
      !status.paginationVerified || !activeStatus.paginationVerified || status.observations !== activeStatus.observations ||
      (committedVintage(status) && committedVintage(activeStatus) && committedVintage(status) !== committedVintage(activeStatus)));
    if (!status.refreshDue && !divergent) {
      sync.decision = { mode: 'no-op', reason: 'already-current' };
      sync.nextCheckAt = Date.now() + 60000;
      return { triggered: false, reason: 'fresh' };
    }
    // A restart loses the in-memory retry ladder. The persisted terminal run
    // on either store still establishes its source deferral or failure cooldown.
    // An ordinary fresh-cache probe must not immediately repeat a failed
    // reconciliation after every process restart.
    const retryAfter = cache => {
      const run = cache.lastRun;
      if (!['failed','partial'].includes(run?.status)) return 0;
      const attemptedAt = new Date(run.completed_at ?? run.started_at).getTime();
      return Math.max(Number.isFinite(attemptedAt) ? attemptedAt + AUTO_REFRESH_FAIL_COOLDOWN_MS : 0,
        parseProgressSummary(run.progress_summary)?.timing?.retryNotBeforeMs ?? 0);
    };
    const deferUntil = Math.max(retryAfter(activeStatus), retryAfter(status));
    if (deferUntil > Date.now()) {
      sync.nextCheckAt = deferUntil;
      return { triggered: false, reason: 'replica-retry-deferred' };
    }
    if (status.empty && !(options.autoEmpty ?? config.autoIngestOnEmpty)) return { triggered: false, reason: 'empty-auto-ingest-disabled' };
    if (!status.empty && !(options.autoStale ?? config.autoRefreshOnStale)) return { triggered: false, reason: 'stale-auto-refresh-disabled' };
    if (isRefreshInProgress()) return { triggered: false, reason: 'already-running' };
    transferred = true;
    refreshData({ db, sync, onlyTargets: [other], preparedTarget: { ...peer, id: other }, automatic: true, trigger: 'ttl', onWarn: options.onWarn,
      reconcileDivergence: divergent, ttlHours }).catch(() => {});
    return { triggered: true, reason: divergent ? 'replica-divergent' : 'replica-stale' };
  } catch (error) {
    if (revision !== sync.revision || isRefreshInProgress()) return { triggered: false, reason: 'already-running' };
    sync.decision = { mode: 'deferred', reason: 'replica-unavailable' };
    sync.targets[other] = { ...sync.targets[other], state: 'failed', reason: error.code === 'SQLITE_PERSISTENCE_UNVERIFIED' ? error.code : 'TARGET_UNAVAILABLE' };
    options.onWarn?.({ message: `Synchronization to ${other} could not be started (${sync.targets[other].reason}); it will be retried.` });
    sync.pending = { ids: [other], request: { startYear: config.ingestStartYear, endYear: config.ingestEndYear,
      indicators: PRODUCTION_METRIC_KEYS }, source: null, startedAt: Date.now(), attempts: 1,
      dueAt: Date.now() + getRefreshRetryDelayMs(0) };
    return { triggered: false, reason: 'replica-unavailable' };
  } finally {
    sync.checking = false;
    if (peer && !transferred) { try { await peer.close?.(); } catch {} }
  }
}

/**
 * Automatic refresh trigger for request serving and server boot.
 *
 * Async decision, fire-and-forget execution: when the cache is empty
 * (and empty auto-ingest is enabled) or stale per CACHE_TTL_HOURS (and stale
 * auto-refresh is enabled), and no refresh is already running or locked, a
 * background refreshData() is launched WITHOUT awaiting it, so requests stay
 * fast and keep serving the current valid dataset while the refresh runs.
 *
 * Safety properties:
 *   - fresh cache → never triggers (no refresh on every request);
 *   - running/locked refresh → never starts a second one;
 *   - a failed run stays recorded in fetch_runs, the previous dataset is
 *     untouched (staged fetch publishes nothing on failure — see
 *     refreshData), and automatic retries back off for
 *     AUTO_REFRESH_FAIL_COOLDOWN_MS so a down API cannot loop refreshes.
 *    Manual refreshes are unaffected by the cooldown.
 *
  * @param {object} [db]
  * @param {{ ttlHours?:number, autoStale?:boolean, autoEmpty?:boolean, onWarn?:Function, ignoreCooldown?:boolean, onTransportFailure?:Function }} [options]
  * `ignoreCooldown` is for the scheduled-retry timer only: the retry ladder
  * already spaces attempts, so the post-failure cooldown must not block it.
  * `onTransportFailure(error)` fires when the background attempt dies with a
  * transport-class error (after the bounded inline retries): server wiring
  * uses it to trigger runtime fallback without changing any retry semantics.
 * @returns {Promise<{ triggered:boolean, reason:string }>}
 */
export async function maybeAutoRefresh(db, options = {}) {
  const handle = db ?? getDb();
  if (options.sync?.activeHandle?.() && options.sync.activeHandle() !== handle) return { triggered: false, reason: 'target-transitioned' };
  const ttlHours = options.ttlHours ?? config.cacheTtlHours;
  const autoStale = options.autoStale ?? config.autoRefreshOnStale;
  const autoEmpty = options.autoEmpty ?? config.autoIngestOnEmpty;

  let status;
  try {
    status = await getCacheStatus(handle, { ttlHours });
  } catch (error) {
    if (isTransportError(error)) {
      try { await options.onTransportFailure?.(error); } catch { /* Keep the last eligible handle if recovery is inconclusive. */ }
    }
    return { triggered: false, reason: 'status-unavailable' };
  }

  // A serving-handle transition retires the old target's pending retry.
  if (refreshRetryTimer !== null && scheduledRetryHandle !== handle) cancelScheduledRefreshRetry();
  if (!status.refreshDue) return maybeRefreshOtherTarget(handle, options, ttlHours, status);
  if (status.empty && !autoEmpty) return { triggered: false, reason: 'empty-auto-ingest-disabled' };
  if (!status.empty && !autoStale) return { triggered: false, reason: 'stale-auto-refresh-disabled' };
  if (isRefreshInProgress()) return { triggered: false, reason: 'already-running' };
  try {
    if ((await refreshLockStatus(handle))?.locked) {
      if (!options.recoverExpired || (await recoverAbandonedRefreshLock(handle, { local: options.localTarget })).skipped) return { triggered: false, reason: 'already-running' };
    }
  } catch (error) {
    if (isTransportError(error)) { try { await options.onTransportFailure?.(error); } catch { /* Existing failover proof remains authoritative. */ } }
    return { triggered: false, reason: 'status-unavailable' };
  }

  // Post-failure cooldown (automatic triggers only): the failed run is already
  // in fetch_runs, so consult it instead of hammering a down API. The
  // scheduled-retry timer bypasses this via ignoreCooldown: the retry ladder
  // itself is the backoff, and re-applying the cooldown would wedge the
  // first 5-minute retry behind a 15-minute gate.
  const lastRun = status.lastRun;
  const sourceRetryNotBeforeMs = Math.max(parseProgressSummary(lastRun?.progress_summary)?.timing?.retryNotBeforeMs ?? 0,
    options.sync?.pending?.retryNotBeforeMs ?? 0);
  if (sourceRetryNotBeforeMs > Date.now()) {
    if (refreshRetryTimer === null) scheduleRefreshRetry(handle, { trigger: status.empty ? 'boot' : 'ttl', onWarn: options.onWarn, sync: options.sync,
      notBeforeMs: sourceRetryNotBeforeMs });
    return { triggered: false, reason: 'source-retry-deferred' };
  }
  if (!options.ignoreCooldown && lastRun && ['failed','partial'].includes(lastRun.status)) {
    const startedAt = new Date(lastRun.started_at).getTime();
    if (Number.isFinite(startedAt) && Date.now() - startedAt < AUTO_REFRESH_FAIL_COOLDOWN_MS) {
      // A restarted process has lost its timer; restore the existing retry path.
      if (refreshRetryTimer === null) scheduleRefreshRetry(handle, { trigger: status.empty ? 'boot' : 'ttl', onWarn: options.onWarn, sync: options.sync });
      return { triggered: false, reason: 'cooldown-after-failure' };
    }
  }

  if (!options.ignoreCooldown && refreshRetryTimer !== null) return {triggered:false,reason:'retry-scheduled'};
  const trigger = status.empty ? 'boot' : 'ttl';
  const pendingActive = options.sync?.pending?.ids.includes(options.sync.identify(handle));
  if (pendingActive && options.sync.pending.dueAt > Date.now()) return { triggered: false, reason: 'sync-retry-scheduled' };
  refreshData({ db: handle, trigger, automatic: true, ttlHours, onWarn: options.onWarn, sync: options.sync, retryPending: Boolean(pendingActive) }).then(
    (summary) => {
      // A partial run publishes nothing, so the stale state persists: give
      // the failure a timed second chance (single-flight, backed off).
      if (summary?.status !== 'success') {
        scheduleRefreshRetry(handle, { trigger, onWarn: options.onWarn, sync: options.sync, notBeforeMs: summary?.timing?.retryNotBeforeMs });
      }
    },
    (error) => {
      // Recorded in fetch_runs by refreshData itself; log without crashing,
      // then schedule the backed-off retry.
      options.onWarn?.({ message: `Automatic ${trigger} refresh failed: ${error.message}` });
      // Phase 8K: a transport-class death means the database itself may be
      // gone (not just the data source): offer failover a chance. All other
      // error classes skip it by classifier construction. Never throws.
      if (isTransportError(error)) {
        try {
          options.onTransportFailure?.(error);
        } catch {
          // Best effort; the retry below proceeds regardless.
        }
      }
      if (error.code !== 'PUBLICATION_OUTCOME_UNKNOWN') {
        scheduleRefreshRetry(handle, { trigger, onWarn: options.onWarn, sync: options.sync, notBeforeMs: error.retryNotBeforeMs });
      }
    },
  );
  return { triggered: true, reason: status.empty ? 'empty' : 'stale' };
}

/**
 * Persistent-cache status: how old the last successful retrieval is, whether it
 * is still inside the configured freshness window, and whether the database holds
 * any observation at all.
 *
 * The World Bank data is cached in SQLite between runs; this is the single place
 * that decides whether a refresh is due because of the TTL (specification
 * section 34 - refresh system).
 *
 * @param {object} db
 * @param {{ttlHours?:number, now?:number}} [options]
 */
export async function getCacheStatus(db, options = {}) {
  const ttlHours = Number(options.ttlHours ?? config.cacheTtlHours);
  const now = options.now ?? Date.now();
  // One read statement captures both records from the same snapshot. This
  // retains a single remote round trip without opening a client-side SQLite
  // batch transaction (which can contend at COMMIT with another process).
  const runs = await queryAll(db, `
    SELECT 'success' AS refresh_record, * FROM (
      SELECT * FROM fetch_runs WHERE status = 'success' ORDER BY id DESC LIMIT 1
    )
    UNION ALL
    SELECT 'attempt' AS refresh_record, * FROM (
      SELECT * FROM fetch_runs ORDER BY id DESC LIMIT 1
    )`);
  let lastSuccessRow = null;
  let lastRunRow = null;
  for (const { refresh_record, ...run } of runs) {
    if (refresh_record === 'success') lastSuccessRow = run;
    else lastRunRow = run;
  }
  const lastSuccessAt = successfulSourceCheckTime(lastSuccessRow);
  // Phase 7B: the observation count is metadata when derived (1 row read);
  // absent row falls back to the legacy COUNT(*) scan. TTL arithmetic is
  // unchanged: strict ageHours < ttlHours on the success-run timestamp.
  const datasetState = await getDatasetState(db);
  const observations = datasetState ? datasetState.observationCount : await countObservations(db);

  let ageHours = null;
  if (lastSuccessAt) {
    const timestamp = new Date(lastSuccessAt).getTime();
    if (Number.isFinite(timestamp)) ageHours = (now - timestamp) / 3_600_000;
  }

  const fresh =
    observations > 0 &&
    ageHours !== null &&
    Number.isFinite(ttlHours) &&
    ttlHours > 0 &&
    ageHours < ttlHours;

  const proof = paginationProof(lastSuccessRow);
  return {
    empty: observations === 0,
    observations,
    wbLastUpdated: datasetState?.maxWbLastUpdated ?? null,
    lastSuccessAt,
    ageHours,
    ttlHours: Number.isFinite(ttlHours) ? ttlHours : null,
    fresh,
    refreshDue: !fresh,
    lastRun: lastRunRow ?? null,
    paginationVerified: Boolean(proof),
    sourceCheckId: proof?.id ?? null,
  };
}

export { getLatestFetchRun };
export default refreshData;
