import { clientIdentity, verifiedProxyIdentity } from './services/proxyIdentity.js';
/**
 * EXPRESS 5 HTTP SERVER (specification sections 15, 34).
 *
 * Every route is a thin translation layer over the service modules:
 * query validation happens here, all economics happens in the services, all
 * SQL lives in the repository. Responses carry methodology/source metadata so
 * any result can be independently verified (§20).
 *
 * Error contract: validation failures → 400 { error: { message, code } };
 * refresh collisions → 409; unknown routes → 404. Production responses never
 * include stack traces.
 */

import cors from 'cors';
import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import config, {
  ALL_METRIC_KEYS,
  FOCUS_COUNTRY,
  FUTURE_METRIC_DEFINITIONS,
  FUTURE_METRIC_KEYS,
  METRICS,
  METRIC_KEYS,
  PRODUCTION_METRIC_KEYS,
  SOURCE_INFO,
  SUBJECT_KEYS,
  describeSubjects,
  getDefinedMetric,
  getMetric,
  getSubject,
} from './config.js';
import { clearRemoteRequestDeadline, closeDb, createPrimaryHandle, describeDbTarget, getDb, initDatabase, openExistingLocalDb, pingDatabase, resolveDbMode, setRemoteRequestDeadline } from './db/index.js';
import { isTransportError } from './db/driver.js';
import {
  verifyRecoveryCoverage,
  computeDatasetState,
  countAggregateCountries,
  countAllCountries,
  countEligibleCountries,
  countObservations,
  getCountry,
  getDatasetFingerprint,
  getDatasetState,
  getEligibleObservations,
  getIndicatorByMetricKey,
  getCountryObservationsRange,
  getMaxWbLastUpdated,
  getObservation,
  refreshLockStatus,
  getObservedCountryIds,
  insertDatasetStateIfAbsent,
  listCountries,
  listFetchRuns,
  listIndicators,
  getLatestPersistedProgress,
  normalizeRefreshProgress,
  refreshRunOutcome,
  parseProgressSummary,
  parseStoredIntegrityChecks,
} from './db/repository.js';
import { describeUniverseRule } from './domain/universe.js';
import { describeMeasure, describeMetric } from './domain/format.js';
import { buildLevelComparisonResponse, COMPARISON_ERROR_CODES } from './services/comparisonService.js';
import { buildCompareResponse, buildGroupEvaluation } from './services/entityCompare.js';
import { persistVerifiedGeneration, startMaintenance } from './services/maintenance.js';
import { createRefreshTargets } from './services/refreshTargets.js';
import { buildAvailability } from './services/availability.js';
import { calendarYear } from './domain/calendar.js';
import { buildGrowthComparisonResponse } from './services/growthComparisonService.js';
import { buildCoveragePanel, buildYoyCoveragePanel, explainTotalChange } from './services/coverageService.js';
import { buildFullRanking } from './services/fullRanking.js';
import { buildFocusHistory, supportsHistoryGrowth } from './services/focusHistory.js';
import { computeTransform, TRANSFORMS } from './domain/transforms.js';
import { buildIndiaYearlyRows } from './services/indiaYearly.js';
import { runIntegrityChecks } from './services/integrity.js';
import {
  cheapIntegrityKey,
  expensiveIntegrityKey,
  getCachedCheapIntegrity,
  getCachedExpensiveIntegrity,
  getCachedIntegrity,
  integrityCacheKey,
  storedReportMatchesCurrentVintage,
} from './services/statusCache.js';
import {
  mergeIntegrityChecks,
  runCheapIntegrityChecks,
  runExpensiveIntegrityChecks,
  runMetadataIntegrityChecks,
} from './services/integrity.js';
import { buildRankVerification, normalizeNeighborCount } from './services/rankVerification.js';
import { buildPeriodSummary } from './services/periodService.js';
import { buildPricesMovement, listPriceCountryGroups, PRICES_ERROR_CODES } from './services/pricesMovementService.js';
import { isPricesMetric, basesForMetric, PRICES_BASIS_INFO as PRICES_BASIS_INFO_REF } from './domain/pricesMovement.js';
import { buildTradeMovement, listTradeCountryGroups, TRADE_ERROR_CODES } from './services/tradeMovementService.js';
import { isTradeMetric, tradeBasesForMetric, TRADE_BASIS_INFO as TRADE_BASIS_INFO_REF } from './domain/tradeMovement.js';
import { buildCapitalMovement, listCapitalCountryGroups, CAPITAL_ERROR_CODES } from './services/capitalMovementService.js';
import { isCapitalMetric, capitalBasesForMetric, CAPITAL_BASIS_INFO as CAPITAL_BASIS_INFO_REF } from './domain/capitalMovement.js';
import { buildFxMovement, listFxCountryGroups, FX_ERROR_CODES } from './services/fxMovementService.js';
import { isFxMetric, fxBasesForMetric, FX_BASIS_INFO as FX_BASIS_INFO_REF } from './domain/fxMovement.js';
import { buildExternalMovement, listExternalCountryGroups, EXTERNAL_ERROR_CODES } from './services/externalMovementService.js';
import { isExternalMetric, externalBasesForMetric, EXTERNAL_BASIS_INFO as EXTERNAL_BASIS_INFO_REF } from './domain/externalMovement.js';
import { buildPopulationMovement, listPopulationCountryGroups, POPULATION_ERROR_CODES } from './services/populationMovementService.js';
import { isPopulationMetric, populationBasesForMetric, POPULATION_BASIS_INFO as POPULATION_BASIS_INFO_REF } from './domain/populationMovement.js';
import { buildFullYoyRanking, buildYoyVerification } from './services/yoyVerification.js';
import { geoCountryForRequest } from './services/geo.js';
import { getCachedAvailableYears } from './services/yearsCache.js';
import {
  ensureDataPresent,
  getCacheStatus,
  getIngestProgress,
  getRefreshLockState,
  getRefreshRetryState,
  isRefreshInProgress,
  isDatabaseRefreshInProgress,
  maybeAutoRefresh,
  REFRESH_LOCK_LEASE_MS,
  recoverAbandonedRefreshLock,
  refreshData,
} from './wb/ingest.js';

/**
 * Data-serving GET endpoints covered by automatic TTL refresh.
 * Health, status, integrity and refresh endpoints are deliberately excluded:
 * they must stay side-effect free (or, for manual refresh, explicit).
 */
const AUTO_REFRESH_PATHS = Object.freeze([
  '/api/years',
  '/api/india/gdp-ranking',
  '/api/focus/yearly',
  '/api/ranking',
  '/api/ranking/verify',
  '/api/yoy-ranking',
  '/api/yoy-ranking/verify',
  '/api/coverage',
  '/api/comparison/level',
  '/api/observations',
  '/api/countries',
  '/api/metadata',
  '/api/indicators',
  '/api/entities',
  '/api/compare',
  '/api/groups/evaluate',
  '/api/periods/summary',
  '/api/movement/prices',
  '/api/prices/country-groups',
  '/api/movement/trade',
  '/api/trade/country-groups',
  '/api/movement/capital',
  '/api/capital/country-groups',
  '/api/movement/fx',
  '/api/fx/country-groups',
  '/api/movement/external',
  '/api/external/country-groups',
  '/api/movement/population',
  '/api/population/country-groups',
]);

/**
 * Phase 8F — ACTIVE database target (not merely configured).
 *
 * The process serves exactly one handle chosen at boot (primary, guarded
 * fallback, or degraded). `activeDbInfo` records WHICH ONE so the Status UI
 * can never display "Turso (production)" while actually serving fallback
 * SQLite. Boot sets it; primary recovery updates it on promotion. Tests may
 * set it via setActiveDbInfo() (documented seam; production paths own it).
 */
function defaultActiveDbInfo() {
  return {
    provider: resolveDbMode() === 'turso' ? 'turso' : 'sqlite',
    isFallback: false,
    isDegraded: false,
    isProduction: process.env.NODE_ENV === 'production',
  };
}
let activeDbInfo = defaultActiveDbInfo();
export function getActiveDbInfo() {
  return { ...activeDbInfo };
}
/** Test/ops seam: replace the active-target record (never a database write). */
export function setActiveDbInfo(info) {
  activeDbInfo = { ...defaultActiveDbInfo(), ...(info ?? {}) };
}

/**
 * Phase 8K — SINGLE authoritative active-target transition.
 *
 * REPORTED TARGET and ACTIVE HANDLE are one logical state: this helper sets
 * the shared cell fields AND the module mirror in one synchronous block (no
 * await between), so no request cycle can observe handle=SQLite with a Turso
 * label or vice versa. All transitions (boot selection, runtime failover,
 * guarded recovery) must go through here — never assign the cell and the
 * mirror at separate sites. data-status derives its label from the same
 * cell the request handles resolve through (see activeTargetOf()).
 */
export function setActiveTarget(shared, { handle = null, provider, isFallback, isDegraded }) {
  const record = {
    provider,
    isFallback: !!isFallback,
    isDegraded: !!isDegraded,
    isProduction: shared?.isProduction ?? process.env.NODE_ENV === 'production',
  };
  if (shared) {
    // One synchronous block, no await: handle + target become visible
    // together, so no request cycle can observe a split state.
    if (handle !== null && handle !== undefined) shared.current = handle;
    shared.provider = record.provider;
    shared.isFallback = record.isFallback;
    shared.isDegraded = record.isDegraded;
    shared.refreshSync?.remember?.(shared.current, record.provider);
  }
  activeDbInfo = { ...defaultActiveDbInfo(), ...record };
  return record;
}

/**
 * Phase 8K — authoritative target read for responses.
 * Prefers the shared handle cell (the same object request routing resolves);
 * falls back to the module mirror for test-constructed apps without boot().
 */
export function activeTargetOf(shared) {
  if (shared && shared.current) {
    return {
      // A fallback cell without an explicit provider is SQLite by definition
      // (failover only ever promotes local SQLite); the configured primary
      // is consulted solely for non-fallback cells lacking a provider.
      provider:
        shared.provider ?? (shared.isFallback ? 'sqlite' : resolveDbMode() === 'turso' ? 'turso' : 'sqlite'),
      isFallback: !!shared.isFallback,
      isDegraded: !!shared.isDegraded,
      isProduction: shared.isProduction ?? process.env.NODE_ENV === 'production',
    };
  }
  return getActiveDbInfo();
}

/**
 * Phase 8F — PUBLIC database descriptor for GET /api/data-status.
 * Safe logical target ONLY: provider + context + display label. Never the
 * Turso hostname/URL, tokens or credentials are excluded from this descriptor.
 */
export function publicDatabaseTarget(info = activeDbInfo) {
  const production = info?.isProduction ?? process.env.NODE_ENV === 'production';
  if (info?.provider === 'turso') {
    return {
      provider: 'turso',
      context: production ? 'production' : 'development',
      label: production ? 'Turso (production)' : 'Turso',
      fallback: false,
    };
  }
  if (info?.isFallback) {
    return {
      provider: 'sqlite',
      context: 'production-fallback',
      label: 'Local SQLite (production fallback)',
      fallback: true,
    };
  }
  return {
    provider: 'sqlite',
    context: production ? 'production' : 'local',
    label: 'Local SQLite',
    fallback: false,
  };
}

/**
 * Phase 8F/8L — guarded primary (Turso) recovery / switch-back.
 *
 * This helper is the smallest safe promotion path WITHOUT hot-swapping
 * under load:
 *
 *   - only when a guarded fallback is actually active (primary configured as
 *     Turso, currently serving fallback SQLite, not degraded);
 *   - REPROBE INTERVAL (WB_RECOVERY_REPROBE_MS, default 15 min): how often
 *     the process asks whether Turso is back — never per-request, never
 *     from data-status;
 *   - CONFIRMATION WINDOW (WB_RECOVERY_CONFIRM_MS, default 60 s): how long
 *     Turso must remain continuously healthy before promotion. One lucky
 *     ping starts the window; it never promotes alone. Set to 0 to opt out
 *     of the stability wait (tests, explicit operator choice);
 *   - never while a refresh is in progress and never while the fallback lock
 *     is held (an in-flight refresh keeps its captured handle to completion);
 *   - every promotion requires a committed coverage and provenance proof;
 *     a failed or inconclusive proof keeps fallback serving;
 *   - a candidate behind the fallback can reconcile through WDI, with the
 *     same proof required again after publication;
 *   - promotion swaps ONLY the future-handle cell (single-threaded assignment:
 *     in-flight requests keep their captured reference); the previous fallback
 *     handle is deliberately left open (never closed under live readers).
 *
 * Degraded mode (no usable fallback) recovers through maybeRecoverDegraded
 * below (Update 012): the maintenance tick re-probes the primary on a bounded
 * cadence instead of requiring a restart. Callers:
 * the TTL middleware (fire-and-forget) and POST /api/data/refresh (awaited,
 * bounded by the probe timeout) so a recovered primary is picked up without
 * a new endpoint and without per-poll work (data-status itself never probes).
 */
export function recoveryReprobeMs() {
  const raw = process.env.WB_RECOVERY_REPROBE_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 15 * 60 * 1000;
}
export function recoveryProbeTimeoutMs() {
  const raw = process.env.WB_RECOVERY_PROBE_TIMEOUT_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 10 * 1000;
}
let lastRecoveryProbeAt = 0;
/**
 * Phase 8L — recovery confirmation state.
 *
 * Two distinct concepts (never conflated):
 *   - REPROBE INTERVAL (WB_RECOVERY_REPROBE_MS): how often the process asks
 *     whether Turso is back. Cooldown-gated; data-status never probes.
 *   - CONFIRMATION WINDOW (WB_RECOVERY_CONFIRM_MS, default 60 s): how long
 *     Turso must remain continuously healthy before promotion. A single
 *     lucky ping never promotes; only sustained health does.
 * During an open window, probes run on a short tick (a quarter of the
 * window, clamped to 50 ms–15 s) with a few progress logs — bounded in both
 * rate and total count, never a storm. Any unhealthy probe resets the window.
 */
let recoveryConfirmation = null;
export function recoveryConfirmMs() {
  const raw = process.env.WB_RECOVERY_CONFIRM_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 60 * 1000;
}
export function recoveryConfirmTickMs(requiredMs) {
  const required = Number(requiredMs);
  if (!Number.isFinite(required) || required <= 0) return 0;
  return Math.min(15000, Math.max(50, Math.floor(required / 4)));
}
/**
 * Phase 8M: cooldown between Turso catch-up refresh attempts. A failed
 * catch-up must not hot-loop (each attempt burns a full World Bank fetch
 * plus failed-run bookkeeping on the primary); the next attempt waits out
 * this window while fallback keeps serving normally.
 */
export function recoveryReconcileCooldownMs() {
  const raw = process.env.WB_RECOVERY_RECONCILE_COOLDOWN_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 30 * 60 * 1000;
}
let lastReconcileAttemptAt = 0;
/** Test seam: inspect or reset the confirmation window (never a DB write). */
export function getRecoveryConfirmation() {
  if (!recoveryConfirmation) return null;
  const { fallback, ...windowState } = recoveryConfirmation;
  return windowState;
}
export function resetRecoveryConfirmation() {
  recoveryConfirmation = null;
}
async function withProbeTimeout(promise, ms, label, controller) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Recovery probe timed out: ${label}`);
          controller?.abort(error);
          reject(error);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function defaultProbePrimary(timeoutMs) {
  const handle = createPrimaryHandle();
  try {
    await withProbeTimeout(pingDatabase(handle), timeoutMs, 'ping');
    const state = await withProbeTimeout(getDatasetState(handle), timeoutMs, 'dataset_state');
    const count = state
      ? state.observationCount
      : await withProbeTimeout(countObservations(handle), timeoutMs, 'count');
    if (!Number.isFinite(count) || count <= 0) {
      try {
        await handle.close?.();
      } catch {
        // Best effort.
      }
      return null;
    }
    return handle;
  } catch {
    try {
      await handle.close?.();
    } catch {
      // Best effort.
    }
    return null;
  }
}
// Compare generation markers only within the same database. The lock token
// also changes across a failed or unchanged refresh.
async function recoveryMarker(handle) {
  const lock = await refreshLockStatus(handle);
  if (!lock) throw new Error('Recovery lock state is unavailable.');
  const state = await getDatasetState(handle);
  return { locked: Boolean(lock.locked), token: JSON.stringify([lock.updatedAt, state?.contentVersion, state?.updatedRunId]) };
}

async function closeQuietly(handle) {
  try {
    await handle?.close?.();
  } catch {
    // Best effort; a failed probe client must never break recovery.
  }
}
/**
 * Phase 8N: single-flight guard. Recovery probes read hundreds of thousands
 * of rows and can run catch-up refreshes lasting minutes; overlapping
 * attempts would pile up full-table scans (and competing publishes) against
 * both databases. Concurrent callers share the in-flight attempt instead.
 * The probe-timestamp gate additionally spaces sequential attempts.
 */
let recoveryFlight = null;
export async function maybeRecoverPrimary(shared, options = {}) {
  // The manual-refresh fast path (reconcile:false) never joins a shared
  // attempt: it must stay a bounded probe+compare so POST latency cannot
  // inherit a minutes-long catch-up started elsewhere.
  if (recoveryFlight) {
    return options?.reconcile === false ? { recovered: false, reason: 'recovery-in-progress' } : recoveryFlight;
  }
  const task = runPrimaryRecovery(shared, options);
  recoveryFlight = task;
  try {
    return await task;
  } finally {
    recoveryFlight = null;
  }
}
async function runPrimaryRecovery(
  shared,
  { onWarn = null, createProbe = null, configuredMode = null, reconcile = true } = {},
) {
  if (!shared?.isFallback || shared?.isDegraded) {
    return { recovered: false, reason: 'not-fallback' };
  }
  // Test seam: production always resolves the real configured mode.
  const mode = configuredMode ?? resolveDbMode();
  if (mode !== 'turso') {
    return { recovered: false, reason: 'primary-not-turso' };
  }
  // Interval gate: the long reprobe interval normally, the short
  // confirmation tick while a window is open. Guard deferrals preserve an
  // open window (only probe OUTCOMES advance or reset it).
  const openWindow = recoveryConfirmation;
  const effectiveInterval = openWindow
    ? recoveryConfirmTickMs(openWindow.requiredMs)
    : recoveryReprobeMs();
  if (Date.now() - lastRecoveryProbeAt < effectiveInterval) {
    return { recovered: false, reason: openWindow ? 'confirming' : 'cooldown' };
  }
  lastRecoveryProbeAt = Date.now();
  if (isRefreshInProgress()) {
    onWarn?.({ message: 'Primary recovery deferred: a refresh is in progress.' });
    return { recovered: false, reason: 'refresh-in-progress' };
  }
  try {
    const lock = await withProbeTimeout(
      getRefreshLockState(shared.current),
      recoveryProbeTimeoutMs(),
      'fallback-lock',
    );
    if (lock?.locked) {
      onWarn?.({ message: 'Primary recovery deferred: fallback refresh lock is held.' });
      return { recovered: false, reason: 'lock-held' };
    }
  } catch {
    onWarn?.({ message: 'Primary recovery deferred: fallback lock unreadable.' });
    return { recovered: false, reason: 'lock-unreadable' };
  }
  const fallback = shared.current;
  const probe = createProbe ?? defaultProbePrimary;
  let candidate = null;
  try {
    candidate = await probe(recoveryProbeTimeoutMs());
  } catch {
    candidate = null;
  }
  if (!candidate) {
    // An unhealthy probe resets any open confirmation window: only
    // CONTINUOUS health promotes, never one lucky ping after silence.
    recoveryConfirmation = null;
    console.warn('Primary database recovery check failed');
    console.warn('Remaining on: Local SQLite (production fallback)');
    onWarn?.({ message: 'Primary still unavailable; staying on fallback.' });
    return { recovered: false, reason: 'primary-unavailable' };
  }
  let promoted = false;
  const promote = () => {
    promoted = true;
    // Promote: future handle() calls serve the revalidated primary. In-flight
    // work keeps its captured fallback reference to completion. Memos are
    // content-keyed (run/content-version) so the new generation simply misses
    // once and re-derives — no invalidation storm, no extra scan scheduled here.
    setActiveTarget(shared, { handle: candidate, provider: 'turso', isFallback: false, isDegraded: false });
    console.log('Promoting primary database: Turso (production)');
    console.log('Database recovery complete: Turso (production)');
    return { recovered: true, reason: 'promoted' };
  };
  const confirmHealthy = () => {
    // Phase 8L confirmation window: sustained health, not one ping. With
    // WB_RECOVERY_CONFIRM_MS=0 the window is skipped (tests / operators
    // that explicitly opt out of the stability wait).
    const required = recoveryConfirmMs();
    if (!(required > 0)) return promote();
    const now = Date.now();
    const windowState = recoveryConfirmation;
    if (!windowState || windowState.fallback !== fallback || windowState.requiredMs !== required) {
      recoveryConfirmation = { fallback, startedAt: now, requiredMs: required, lastTickLogged: 0, lastHealthyAt: now };
      console.log('Primary database available: Turso (production)');
      console.log(`Recovery confirmation started: ${Math.round(required / 1000)}s`);
      return { recovered: false, reason: 'confirming' };
    }
    windowState.lastHealthyAt = now;
    const elapsed = now - windowState.startedAt;
    if (elapsed >= required) {
      // Promotion always rests on the just-completed validation above (fresh
      // ping + generation compare), never on a stale window alone.
      recoveryConfirmation = null;
      return promote();
    }
    const tick = recoveryConfirmTickMs(required);
    const tickIndex = tick > 0 ? Math.floor(elapsed / tick) : 0;
    if (tickIndex > windowState.lastTickLogged) {
      windowState.lastTickLogged = tickIndex;
      console.log(`Primary still available: ${Math.floor(elapsed / 1000)}/${Math.round(required / 1000)}s`);
    }
    return { recovered: false, reason: 'confirming' };
  };
  // The ordinary read path still uses the active handle. Recovery is the
  // only path that compares committed rows, once per eligible probe.
  const verify = async () => {
    const marker = async (db) => withProbeTimeout(recoveryMarker(db), recoveryProbeTimeoutMs(), 'generation');
    const [beforePrimary, beforeFallback] = await Promise.all([marker(candidate), marker(fallback)]);
    if (beforePrimary.locked || beforeFallback.locked) return { safe: false, busy: true };
    const controller = new AbortController();
    const compareBudgetMs = reconcile ? Math.max(120000, recoveryProbeTimeoutMs() * 6) : recoveryProbeTimeoutMs();
    const proof = await withProbeTimeout(
      verifyRecoveryCoverage(candidate, fallback, controller.signal),
      compareBudgetMs, 'content-compare', controller,
    );
    const [afterPrimary, afterFallback] = await Promise.all([marker(candidate), marker(fallback)]);
    if (shared.current !== fallback || !shared.isFallback || isRefreshInProgress() ||
        afterPrimary.locked || afterFallback.locked ||
        beforePrimary.token !== afterPrimary.token || beforeFallback.token !== afterFallback.token) {
      return { safe: false, busy: true };
    }
    return proof;
  };

  try {
    let proof = await verify();
    if (proof.safe) {
      console.log(`Primary coverage verified (${proof.rowsCompared} stored rows compared)`);
      return confirmHealthy();
    }
    recoveryConfirmation = null;
    if (proof.busy) return { recovered: false, reason: 'generation-changed' };
    onWarn?.({ message: `Primary coverage could not be verified (${proof.reason}); staying on fallback.` });
    if (!reconcile || ['invalid-observations', 'indicator-identity'].includes(proof.reason)) {
      return { recovered: false, reason: 'primary-behind' };
    }
    if (Date.now() - lastReconcileAttemptAt < recoveryReconcileCooldownMs()) {
      return { recovered: false, reason: 'reconcile-cooldown' };
    }
    lastReconcileAttemptAt = Date.now();
    try {
      shared.refreshSync?.remember?.(candidate, 'turso');
      const summary = await refreshData({ db: candidate, trigger: 'recovery', preserveObservationKeys: true, automatic: true, recoveryReason: proof.reason,
        sync: shared.refreshSync, onWarn });
      if (summary?.status !== 'success') return { recovered: false, reason: 'reconcile-failed' };
    } catch {
      onWarn?.({ message: 'Primary catch-up refresh failed; staying on fallback.' });
      return { recovered: false, reason: 'reconcile-failed' };
    }
    proof = await verify();
    if (!proof.safe) {
      onWarn?.({ message: 'Primary coverage still unverified after catch-up; staying on fallback.' });
      return { recovered: false, reason: proof.busy ? 'generation-changed' : 'primary-behind' };
    }
    return confirmHealthy();
  } catch {
    recoveryConfirmation = null;
    onWarn?.({ message: 'Primary verification unavailable; staying on fallback.' });
    return { recovered: false, reason: 'generation-unknown' };
  } finally {
    if (!promoted && candidate !== fallback) await closeQuietly(candidate);
  }
}

/**
 * Update 012 (F03) — AUTOMATIC RECOVERY FROM DEGRADED BOOT.
 *
 * Degraded mode (primary unreachable at boot, no usable fallback) previously
 * recovered only via restart/redeploy. The existing 60 s maintenance tick now
 * re-probes the primary through this single-flight, cooldown-gated path:
 * a FRESH Turso handle (never the possibly-poisoned boot client) is given the
 * same bounded init budget as boot (DB_INIT_TIMEOUT_MS, enforced at the fetch
 * layer — see db/index.js); only a fully validated probe (init + ping +
 * dataset-state read) promotes it and marks the service ready. The previous
 * degraded handle is deliberately left open (in-flight readers keep their
 * reference), matching maybeRecoverPrimary's promotion rule. An empty but
 * reachable primary promotes too: the next maintenance decision then applies
 * the normal empty-store/TTL rules — no acquisition is forced here, and a
 * populated committed dataset simply resumes serving (its freshness is then
 * judged by the usual maybeAutoRefresh decision on the following tick).
 * Cooldown + single-flight bound the cost: at most one probe per minute,
 * each itself deadline-bounded. No new scheduler is introduced.
 */
export const DEGRADED_REPROBE_MS = 60000;
let lastDegradedProbeAt = 0;
let degradedRecoveryFlight = null;
/** Test seam: reset degraded-recovery coordination (never a DB write). */
export function resetDegradedRecoveryState() {
  lastDegradedProbeAt = 0;
  degradedRecoveryFlight = null;
}
export async function maybeRecoverDegraded(shared, { onWarn = null, createProbe = null, configuredMode = null } = {}) {
  if (degradedRecoveryFlight) return degradedRecoveryFlight;
  const task = (async () => {
    if (!shared?.isDegraded) return { recovered: false, reason: 'not-degraded' };
    const mode = configuredMode ?? resolveDbMode();
    if (mode !== 'turso' || (!createProbe && !config.tursoDatabaseUrl)) {
      return { recovered: false, reason: 'primary-not-turso' };
    }
    if (Date.now() - lastDegradedProbeAt < DEGRADED_REPROBE_MS) {
      return { recovered: false, reason: 'cooldown' };
    }
    lastDegradedProbeAt = Date.now();
    if (isRefreshInProgress()) return { recovered: false, reason: 'refresh-in-progress' };
    let candidate = null;
    let promoted = false;
    try {
      setRemoteRequestDeadline(config.dbInitTimeoutMs);
      try {
        candidate = (createProbe ?? createPrimaryHandle)();
        await initDatabase(candidate);
        await pingDatabase(candidate);
        const state = await getDatasetState(candidate);
        const count = state ? state.observationCount : await countObservations(candidate);
        if (!Number.isFinite(count) || count < 0) throw new Error('Degraded recovery probe returned no dataset state.');
      } finally {
        clearRemoteRequestDeadline();
      }
      setActiveTarget(shared, { handle: candidate, provider: 'turso', isFallback: false, isDegraded: false });
      markServiceReady('ready');
      promoted = true;
      console.log('Database recovery: primary reachable; leaving degraded mode.');
      console.log('Database status: ready');
      return { recovered: true, reason: 'promoted' };
    } catch (error) {
      onWarn?.({ message: 'Primary still unavailable; staying in degraded mode.' });
      return { recovered: false, reason: 'primary-unavailable' };
    } finally {
      if (!promoted && candidate && candidate !== shared.current) await closeQuietly(candidate);
    }
  })();
  degradedRecoveryFlight = task;
  try {
    return await task;
  } finally {
    degradedRecoveryFlight = null;
  }
}

/**
 * Phase 8I — RUNTIME Turso→SQLite failover (genuine transport failure only).
 *
 * Boot fallback covers "Turso down at startup". This covers "Turso dies
 * mid-serving": when an operation against the primary Turso handle escapes
 * with a transport-class error — i.e. AFTER the existing bounded retries
 * (driver single read-retry, refresh inline attempts) are exhausted — the
 * process may promote the validated local fallback instead of erroring
 * every subsequent request until restart.
 *
 * Safety properties (mirroring boot fallback + recovery):
 *   - classification first: ONLY isTransportError() qualifies. SQL,
 *     constraint, validation, auth, World Bank, and application errors
 *     never fail over (they also fail the classifier by construction);
 *   - policy from the environment: DB_MODE=turso AND ALLOW_LOCAL_DB_FALLBACK
 *     (test seams: mode/allowFallback/openFallback params; production always
 *     resolves the real configuration);
 *   - validation reuses openExistingLocalDb(): file exists, readable,
 *     observations > 0, schema valid. Nothing is created, seeded, or
 *     fabricated — a missing/empty local DB means "no failover", and the
 *     original error propagates unchanged;
 *   - the failed transaction is already rolled back by driver transaction()
 *     before the error can reach here: failover NEVER resumes a broken tx;
 *   - promotion swaps ONLY the future-handle cell (single-threaded
 *     assignment); in-flight requests keep captured references; the old
 *     Turso handle is never closed under readers;
 *   - cooldown-gated (WB_FAILOVER_COOLDOWN_MS, default 5 min) plus
 *     single-flight: concurrent failures share one validation, and a
 *     missing fallback costs one cheap file check per cooldown window —
 *     never per-request ping storms, never oscillation (post-promotion the
 *     active handle is fallback, so this path goes quiet).
 */
export function failoverCooldownMs() {
  const raw = process.env.WB_FAILOVER_COOLDOWN_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 5 * 60 * 1000;
}
let lastFailoverAttemptAt = 0;
let failoverFlight = null;
/**
 * Phase 8M: throttled "not triggered" diagnostic. A transport error that
 * does NOT promote fallback must still say why (policy, cooldown, missing
 * backup, already-fallback) — but an outage generates one per failing
 * request, so repeats of the same method+reason stay quiet for 60 s.
 */
let lastFailoverSkipLogAt = 0;
let lastFailoverSkipKey = '';
export function logFailoverNotTriggered(reason, req) {
  const now = Date.now();
  const key = `${req?.method ?? 'GET'} ${reason}`;
  if (key === lastFailoverSkipKey && now - lastFailoverSkipLogAt < 60000) return;
  lastFailoverSkipKey = key;
  lastFailoverSkipLogAt = now;
  console.warn('Database transport error detected');
  console.warn(`Failover not triggered: reason = ${reason}`);
}
export async function maybeFailoverToFallback(
  shared,
  { onWarn = null, mode = null, allowFallback = null, openFallback = null } = {},
) {
  const effectiveMode = mode ?? resolveDbMode();
  if (effectiveMode !== 'turso') return { failedOver: false, reason: 'primary-not-turso' };
  const fallbackAllowed = allowFallback ?? config.allowLocalDbFallback;
  if (!fallbackAllowed) return { failedOver: false, reason: 'fallback-disabled' };
  if (!shared || shared.isFallback || shared.isDegraded) return { failedOver: false, reason: 'not-primary' };
  if (failoverFlight) return failoverFlight;
  if (Date.now() - lastFailoverAttemptAt < failoverCooldownMs()) {
    return { failedOver: false, reason: 'cooldown' };
  }
  lastFailoverAttemptAt = Date.now();
  const task = (async () => {
    // Phase 8L terminal state machine: human-readable lines, logical names
    // only (never hosts, URLs, tokens, or credentials).
    console.warn('Primary database unavailable: Turso (production)');
    console.warn('Reason: transport failure detected');
    console.warn('Fallback enabled: yes');
    let opened = null;
    try {
      opened = await (openFallback ?? openExistingLocalDb)();
    } catch {
      opened = null;
    }
    if (!opened?.handle) {
      console.warn('Local fallback unavailable');
      console.warn('Remaining on: Turso (production)');
      onWarn?.({ message: 'Turso unavailable and no usable local fallback exists; staying on primary.' });
      return { failedOver: false, reason: 'no-valid-fallback' };
    }
    console.warn('Valid local backup found: yes');
    console.warn('Switching to: Local SQLite (production fallback)');
    setActiveTarget(shared, { handle: opened.handle, provider: 'sqlite', isFallback: true, isDegraded: false });
    console.warn('Database failover complete: Local SQLite (production fallback)');
    return { failedOver: true, reason: 'promoted-fallback' };
  })();
  failoverFlight = task;
  try {
    return await task;
  } finally {
    failoverFlight = null;
  }
}

/**
 * Phase 8G — service readiness (liveness vs readiness).
 *
 * LIVENESS ("the process is alive") is answered by /api/health from the
 * moment listen() succeeds. READINESS ("ready to serve normal application
 * requests") is granted only after database/data initialization completes.
 * boot() listens FIRST, then initializes, then marks ready — so a cold
 * start serves an explicit machine-readable 503 DATA_SERVICE_STARTING
 * instead of connection-refused. The check is a process-state flag: zero
 * database work, zero scans, never a write.
 */
// Default is READY: test-constructed apps via createApp() (no boot()) serve
// normally. The real boot() explicitly marks starting before listen() so the
// gate is active exactly while initialization runs.
let serviceReadiness = {
  ready: true,
  state: 'ready',
  message: 'Data service is ready.',
};
export function getServiceReadiness() {
  return { ...serviceReadiness };
}
/** Test seam: drive the readiness gate without booting (never a DB write). */
export function setServiceReadiness(info) {
  serviceReadiness = {
    ready: false,
    state: 'starting',
    message: 'Data service is starting. It will be ready shortly.',
    ...(info ?? {}),
  };
}
export function markServiceReady(state = 'ready') {
  serviceReadiness = {
    ready: true,
    state,
    message:
      state === 'degraded'
        ? 'Data service is serving in degraded mode (empty dataset, no automatic seeding).'
        : 'Data service is ready.',
  };
}

/** Shared methodology block for auditability (§20). */
export function methodologyBlock() {
  return {
    source: SOURCE_INFO.provider,
    dataset: SOURCE_INFO.dataset,
    rankWording: SOURCE_INFO.rankWording,
    rankDisclaimer: SOURCE_INFO.rankDisclaimer,
    levelRanking: 'value in the metric-declared direction (DESC; ASC where the registry declares lower-values-first), ISO3 ASC; rank = 1-based ordinal position. Ties are ordered deterministically by ISO3 and therefore receive distinct ordinal positions.',
    yoyFormula: '((currentRaw / previousRaw) - 1) * 100, raw values only; missing or non-positive base yields null, never 0%.',
    yoyRanking: 'YoY DESC, ISO3 ASC; denominator counts valid YoY pairs only.',
    numericalRepresentation:
      'Observations are stored as SQLite REAL (IEEE-754 double, used for all comparisons and arithmetic — deterministic for a fixed snapshot) alongside value_raw TEXT (canonical decimal string, audit only). Nothing is rounded before calculation; formatting is presentation-only.',
    universeRule: describeUniverseRule(),
    pricesMovement:
      'Prices-only canonical methodology (prices/method-cpiindex.txt, prices/cpiInflationmethodology.txt, prices/gdpDeflator.txt): CPI Index 2 bases (annual raw, no rank; period endpoint change (E/S-1)*100, ASC competition rank); CPI Inflation 3 bases (annual raw; average S+1..E; cumulative prod(S+1..E)(1+r/100)-1, all ASC competition); GDP-deflator 3 bases (same structure). Observed/Like-for-like are universes, identical formulas. Benchmark=mean(other eligible), PP=benchmark-focus, focus excluded. Full precision; competition ranking (1,1,3). Missing required years invalidate the period (never zero-filled/interpolated). Country groups are dynamic WB classifications (income/region/lending); Developed/Developing/Underdeveloped labels are not in the authoritative data and are not exposed.',
    tradeMovement:
      'Trade-only canonical methodology (trade/tademethod.txt): annual value (raw, DESC competition rank, USD gap); CAGR ((E/S)^(1/(E-S))-1, DESC, pp gap, start>0 required, end=0 valid as -100%); inclusive period total S..E (11/11/21 obs, DESC, USD gap); inclusive period average total/(E-S+1) (DESC, USD/year gap). Observed/Like-for-like are universes, identical formulas. Benchmark=mean(other eligible), gap=benchmark-focus, focus excluded. Full precision; competition ranking (1,1,3). Missing required years exclude the economy (never zero-filled/interpolated). Current-US$ values are nominal (quantities, prices, exchange rates, composition), not real-volume growth.',
    capitalMovement:
      'Capital-only canonical methodology (capitalflow/capitalflowmethod.txt): FDI annual raw, cumulative sum S+1..E, average sum/(E-S) (all DESC, USD gaps); FDI/GDP annual raw WDI ratio, average ratio S+1..E, cumulative FDI/cumulative GDP (all DESC, pp gaps); unranked endpoint diagnostics only; no % growth basis. Gap = country-focus minus other-eligible mean (positive = above). Negative/zero flows are data. Full precision; competition ranking (1,1,3). Missing required years (incl. GDP legs) exclude the economy. Cumulative FDI is summed flows, never a stock.',
    fxMovement:
      'FX-only canonical methodology (ExchangeRate/exchangerate.txt): annual level raw LCU per US$ (never ranked/benchmarked); annual change ((t/t-1)-1, DESC competition, frozen direction); period change ((E/S)-1 endpoints-only, DESC competition); CAGR display-only secondary. Benchmark = leave-one-out MEDIAN eligible-economy change; gap = country − median (pp). Positive = depreciation vs USD. Full precision. Missing t-1/t or S/E excludes. Nominal official bilateral vs USD only; no continuity metadata stored (no fabricated detectors).',
    externalMovement:
      'External-only canonical methodology (ExternalSector/externalsector.txt): CA annual/average/cumulative CA/GDP from CA+GDP legs (S+1..E, pp); reserves annual stock (USD, size-only), endpoint % change S/E (pp), annual import coverage R/Imports*12 (months); remittances annual/cumulative/average S+1..E (USD) + cumulative intensity ΣRemit/ΣGDP (pp). All DESC competition; per-basis frozen mean/median LOO benchmark (median: reserves stock/change, remittance levels; mean: ratios/coverage); gap = country − benchmark. Negative/zero are data. Full precision; strict completeness.',
    populationMovement:
      'Population-only canonical methodology (population/pop.txt): annual stock (raw, DESC, mean gap, people); endpoint absolute change E−S (DESC, mean gap, people); endpoint % growth (DESC, mean gap, pp) with display-only CAGR. Stock semantics: never summed/averaged/sequenced. Gap = country − mean (positive = above). Full precision; competition ranking (1,1,3). Missing endpoints exclude. Estimates, not headcounts; no welfare claims.',
  };
}

function httpError(status, message, code = null) {
  const error = new Error(message);
  error.httpStatus = status;
  if (code) error.code = code;
  return error;
}

function parseYear(value, name) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d{4}$/.test(value) ? Number(value) : NaN;
  const thisYear = calendarYear();
  if (!Number.isInteger(n) || n < 1960 || n > thisYear + 1) {
    throw httpError(400, `Invalid ${name}: expected an integer year between 1960 and ${thisYear + 1}.`, 'INVALID_YEAR');
  }
  return n;
}

function parseMetric(value, fallback = null) {
  if (value === undefined || value === null || value === '') {
    if (fallback) return fallback;
    throw httpError(400, `Missing indicator. Valid keys: ${ALL_METRIC_KEYS.join(', ')} (or an exact World Bank indicator code).`, 'INVALID_INDICATOR');
  }
  try {
    return getMetric(String(value)).key;
  } catch {
    throw httpError(400, `Unknown indicator "${value}". Valid keys: ${ALL_METRIC_KEYS.join(', ')} (or an exact World Bank indicator code).`, 'INVALID_INDICATOR');
  }
}

/**
 * Optional analysis-subject filter (additive; never required). Only curated
 * registry subjects are accepted; anything else fails closed with 400 so the
 * frontend can never invent a subject server-side.
 */
function parseOptionalSubject(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  try {
    return getSubject(String(value)).key;
  } catch {
    throw httpError(
      400,
      `Unknown analysis subject "${value}". Valid subjects: ${SUBJECT_KEYS.join(', ')}.`,
      'INVALID_SUBJECT',
    );
  }
}

function parseCountry(value, fallback = FOCUS_COUNTRY.iso3) {
  const raw = value === undefined || value === null || value === '' ? fallback : String(value);
  const iso3 = raw.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(iso3)) {
    throw httpError(400, `Invalid country "${value}". Expected a 3-letter ISO3 code (e.g. IND).`, 'INVALID_COUNTRY');
  }
  return iso3;
}

/**
 * Phase-1 focus-country resolution (generic focus abstraction).
 *
 *   - omitted/blank country parameter -> default focus (IND), no lookup
 *   - explicit valid ISO3 of an eligible country -> that ISO3
 *   - explicit invalid ISO3 (bad format, unknown code, or aggregate entity)
 *     -> 400 INVALID_COUNTRY, NEVER a silent fallback to IND
 *
 * Only an OMITTED parameter defaults to IND.
 */
async function parseFocusCountry(db, value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return FOCUS_COUNTRY.iso3;
  }
  const iso3 = parseCountry(value);
  const meta = await getCountry(db, iso3);
  if (!meta) {
    throw httpError(
      400,
      `Unknown country "${value}". Expected the ISO3 code of an eligible country/economy (e.g. IND).`,
      'INVALID_COUNTRY',
    );
  }
  // Known official aggregates are addressable as entities (e.g.
  // /api/compare with entityB=aggregate:WLD), never as countries here:
  // this route serves stored country observations only, so the refusal
  // names the correct path instead of looking like a broken endpoint.
  if (meta.is_aggregate === 1) {
    throw httpError(
      400,
      `"${value}" is an official World Bank aggregate ("${meta.name ?? iso3}"), not a country. ` +
      `This route serves stored country observations only; compare aggregates via /api/compare with an aggregate: entity.`,
      'INVALID_COUNTRY',
    );
  }
  return iso3;
}

function parsePositiveInt(value, name, { fallback = null, min = 1, max = 500 } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number.parseInt(String(value), 10);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw httpError(400, `Invalid ${name}: expected an integer between ${min} and ${max}.`, 'INVALID_PAGINATION');
  }
  return n;
}

/** Wrap async handlers so rejections reach the error middleware. */
const ah = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

/**
 * DB-level refresh-lock signal for the cold-start gate. Never throws on the
 * read path: an unreadable lock simply means "no lock evidence".
 */
async function isRefreshLocked(db) {
  try {
    return (await getRefreshLockState(db))?.locked === true;
  } catch {
    return false;
  }
}

/**
 * Manual-refresh admin authentication.
 *
 * When REFRESH_ADMIN_TOKEN is configured, POST /api/data/refresh requires
 * `Authorization: Bearer <token>` and anything else fails closed with 401.
 * When unconfigured (local development, tests) the endpoint stays open, but
 * production boot refuses to start without the token (see boot()).
 * Comparison is constant-time; the token is never logged or returned.
 */
function requireRefreshAuth(req) {
  const token = config.refreshAdminToken;
  if (!token) return;
  const header = req.headers.authorization ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  const a = Buffer.from(presented);
  const b = Buffer.from(token);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return;
  throw httpError(401, 'Manual refresh requires a valid admin token (Authorization: Bearer <token>).', 'REFRESH_UNAUTHORIZED');
}

/**
 * Minimal refresh-specific abuse protection (manual POST /api/data/refresh
 * only; analytical reads have their separate shared budget). In-memory sliding
 * window per client IP; intentionally dependency-free. Returns the
 * Retry-After seconds when the caller is over budget, else null.
 */
const refreshAttemptLog = new Map();
export function resetRefreshRateLimiter() {
  refreshAttemptLog.clear();
}
function refreshRateLimitCheck(req) {
  const max = config.refreshRateLimitMax;
  const windowMs = config.refreshRateLimitWindowMs;
  if (!(max > 0) || !(windowMs > 0)) return null;
  const now = Date.now();
  const key = clientIdentity(req);
  const log = (refreshAttemptLog.get(key) ?? []).filter((t) => now - t < windowMs);
  if (log.length >= max) {
    return Math.max(1, Math.ceil((log[0] + windowMs - now) / 1000));
  }
  log.push(now);
  refreshAttemptLog.set(key, log);
  return null;
}

/**
 * CORS policy: exact-match allowlist from CORS_ORIGINS when configured;
 * permissive development default otherwise. Requests without an Origin
 * header (curl, tests, server-to-server) are always allowed. Production boot
 * refuses to start without an explicit list (see boot()).
 */
function corsOptions() {
  const origins = config.corsOrigins;
  if (!origins || origins.length === 0) return {};
  return {
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (origins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
  };
}

export function createApp({ db = null, autoRefresh = null, shared = null } = {}) {
  const app = express();
  // Phase 8F: when boot passes a shared handle cell, all requests resolve
  // through it so a guarded primary recovery can promote future traffic
  // without restarting. Plain { db } keeps working exactly as before.
  const handle = shared ? () => shared.current ?? getDb() : () => db ?? getDb();
  // Test seam: server.test.js and ttlRefresh.test.js control this explicitly.
  // Production default follows WB_AUTO_REFRESH_ON_STALE (default true).
  const autoRefreshEnabled = autoRefresh ?? config.autoRefreshOnStale;

  app.disable('x-powered-by');
  app.use(cors(corsOptions()));
  app.use(express.json({ limit: '64kb' }));
  // Match Express's default case-insensitive, optional-trailing-slash routes.
  // Authorization/read-only/budget middleware must recognize every route variant.
  const routePath = req => req.path.toLowerCase().replace(/\/+$/, '');

  // ---------- readiness gate (Phase 8G) ----------
  // Before initialization completes, every /api route EXCEPT /api/health
  // answers 503 DATA_SERVICE_STARTING (liveness stays 200 so orchestrators
  // and the frontend can distinguish "starting" from "dead"). Pure
  // process-state check: no database work, no scans, no writes. Placed
  // before the TTL middleware so nothing auto-triggers pre-ready.
  app.use((req, res, next) => {
    const path = routePath(req);
    if (!config.publicReadApiEnabled && /^\/api\/public(?:\/|$)/.test(path)) {
      return res.status(404).json({ error: { message: `Unknown endpoint: ${req.method} ${req.path}`, code: 'NOT_FOUND' } });
    }
    if (getServiceReadiness().ready) return next();
    if (path === '/api/health' || path === '/api/capabilities') return next();
    if (!path.startsWith('/api/')) return next();
    res.status(503).json({
      error: {
        message: 'Data service is starting. It will be ready shortly.',
        code: 'DATA_SERVICE_STARTING',
      },
      ready: false,
      state: getServiceReadiness().state,
    });
  });

  // Budget legacy reads before TTL checks as well as their published aliases.
  // The paths are registered synchronously below before requests can arrive.
  const publicReadPaths = new Set(['/api/india/gdp-ranking', '/api/integrity', '/api/geo/country']);
  app.use((req,res,next)=>{
    if(routePath(req).startsWith('/api/public/')) {
      for(const name of ['Cache-Control','CDN-Cache-Control','Vercel-CDN-Cache-Control'])res.setHeader(name,name==='Cache-Control'?'private, no-store':'no-store');
    }
    next();
  });
  const publicBudgets = new Map();
  const limitPublicRead = (req, res, next) => {
    if (req.readBudgetCounted) return next();
    if(routePath(req)!=='/api/capabilities' && process.env.API_PROXY_SECRET && !(routePath(req).startsWith('/api/public/') && !config.publicReadApiEnabled) && !verifiedProxyIdentity(req)) throw httpError(403,'Use the public website for research requests.','TRUSTED_INGRESS_REQUIRED');
    const minute = Math.floor(Date.now() / 60000);
    const key = clientIdentity(req);
    const previous = publicBudgets.get(key);
    const count = previous?.minute === minute ? previous.count : 0;
    if (count >= 60) {
      res.setHeader('Retry-After', String(60 - Math.floor(Date.now() / 1000) % 60));
      return res.status(429).json({ error: { code: 'PUBLIC_READ_RATE_LIMITED', message: 'Public read request limit reached. Retry after the indicated delay.' } });
    }
    if (!previous && publicBudgets.size >= 2048) publicBudgets.delete(publicBudgets.keys().next().value);
    publicBudgets.set(key, { minute, count: count + 1 });
    req.readBudgetCounted = true;
    req.publicCatalogRead = routePath(req).startsWith('/api/public/');
    next();
  };
  // Runtime publication state is available even while data is starting.
  // It reads configuration only, shares read abuse protection and is never cached.
  app.get('/api/capabilities', limitPublicRead, (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ publicReadApiEnabled: config.publicReadApiEnabled });
  });
  app.use((req, res, next) => ['GET', 'HEAD'].includes(req.method) && publicReadPaths.has(routePath(req)) ? limitPublicRead(req, res, next) : next());

  // ---------- automatic TTL refresh ----------
  // Fire-and-forget: when the cache is empty or stale, a background refresh
  // starts WITHOUT awaiting it, so the current request keeps serving the
  // current valid dataset. maybeAutoRefresh() guarantees at most one refresh
  // (in-memory flag + SQLite mutex) and backs off after failures.
  if (autoRefreshEnabled) {
    // Only the server controls check cadence. Query-string changes cannot cause
    // metadata reads on every request; publication/refresh locks still decide writes.
    let lastCheck = 0;
    let lastTarget = null;
    app.use((req, res, next) => {
      (async () => {
        try {
          if (req.method === 'GET' && !verifiedProxyIdentity(req) && req.query.readOnly !== '1' && AUTO_REFRESH_PATHS.includes(req.path)) {
            const target = handle();
            if (lastTarget === target && Date.now() - lastCheck < 60000) return next();
            lastTarget = target;
            lastCheck = Date.now();
            // Phase 8F: while serving fallback, opportunistically re-probe the
            // primary (cooldown-gated inside maybeRecoverPrimary: no storm, no
            // per-request work beyond a timestamp check when cooling down).
            if (shared?.isFallback) {
              maybeRecoverPrimary(shared, {
                onWarn: (w) => console.warn(`Primary recovery: ${w.message}`),
                reconcile: !shared.refreshSync?.pending,
                ...(shared.recoveryPolicy ?? {}),
              }).catch(() => {});
            }
            const decision = await maybeAutoRefresh(handle(), {
              sync: shared?.refreshSync,
              recoverExpired: Boolean(shared?.refreshSync), localTarget: shared?.provider === 'sqlite',
              onWarn: (w) => console.warn(`Auto-refresh: ${w.message}`),
              // Phase 8K: a background attempt dying transport-class means the
              // database itself may be gone (route handlers that swallow DB
              // errors never reach the failover middleware). Fail over without
              // changing retry semantics; the cooldown gate bounds validation.
              onTransportFailure: (failure) => {
                maybeFailoverToFallback(shared, {
                  onWarn: (w) => console.warn(`Runtime failover: ${w.message}`),
                  cause: failure,
                  ...(shared.failoverPolicy ?? {}),
                }).catch(() => {});
              },
            });
            if (decision.triggered) res.setHeader('X-Auto-Refresh', decision.reason);
          }
        } catch {
          // Auto-refresh must never break a data request.
        }
        next();
      })();
    });
  }

  // ---------- health ----------
  // Liveness probe: always answers once listen() succeeds, even while
  // initialization continues. The additive ready/state fields distinguish
  // "alive but starting" from "ready" without changing the historical
  // status/time/database/methodology contract. Never exposes the server
  // filesystem path, environment values, or secrets.
  app.get('/api/health', (req, res) => {
    const readiness = getServiceReadiness();
    res.json({
      status: 'ok',
      time: new Date().toISOString(),
      database: 'ok',
      ready: readiness.ready,
      state: readiness.state,
      methodology: methodologyBlock(),
    });
  });

  // Public catalog routes reuse the same validators and response handlers.
  // Their exact paths are outside the legacy UI's automatic TTL trigger list.
  const publicRead = (path, handler) => {
    publicReadPaths.add(path);
    app.get(path, limitPublicRead, handler);
    if (config.publicReadApiEnabled) {
      const alias = path.replace('/api/', '/api/public/');
      publicReadPaths.add(alias);
      // Bind passive semantics to the actual registered alias, including HEAD.
      app.get(alias, (req, res, next) => { req.publicCatalogRead = true; next(); }, limitPublicRead, handler);
    }
  };

  // ---------- default-country geolocation ----------
  // UX default only (never analytical): resolves the requester's eligible
  // ISO3 once, or null when detection is unavailable/invalid. Always 200 —
  // provider outages must never break the frontend bootstrap. Deliberately
  // excluded from AUTO_REFRESH_PATHS (side-effect free) and carrying no
  // methodology block (nothing here is economics).
  app.get('/api/geo/country', ah(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const iso3 = await geoCountryForRequest(handle(), req);
    res.json({ iso3, source: iso3 ? 'geoip' : 'fallback' });
  }));

  // ---------- years ----------
  publicRead('/api/years', ah(async (req, res) => {
    res.setHeader('Cache-Control','private, no-store');
    const h = handle();
    const yearTarget=activeTargetOf(shared);
    // Cold-start seeding: the database is empty and the first ingest is
    // still running (boot or TTL-triggered empty refresh). There are no
    // years to report yet — say so explicitly instead of returning an empty
    // range the frontend could mistake for "no data". The frontend treats
    // DATA_LOADING as still-starting (warm-up continues), not as a failure.
    // Phase 7B: emptiness from dataset_state when derived (1 row, not a
    // full COUNT scan); absent row keeps the legacy scan.
    const datasetState = await getDatasetState(h);
    const observationCount = datasetState ? datasetState.observationCount : await countObservations(h);
    if (observationCount === 0 && (isRefreshInProgress() || (await isRefreshLocked(h)))) {
      res.status(503).json({
        error: {
          message: 'Data service is starting and the first dataset is not published yet. Retry shortly.',
          code: 'DATA_LOADING',
        },
      });
      return;
    }
    const available = await getCachedAvailableYears(h,datasetState);
    res.json({
      ...available,
      defaults: { startYear: config.defaultStartYear, endYear: config.defaultEndYear },
      generation: { contentVersion: datasetState?.contentVersion ?? null, runId: datasetState?.updatedRunId ?? null },
      database: publicDatabaseTarget(yearTarget),
      sourceVintage: datasetState?.maxWbLastUpdated ?? null,
      latestByMetric: Object.fromEntries(Object.entries(available.perMetric??{}).map(([key,years])=>[key,years.at(-1)??null])),
      selectionPolicy: 'latest-published-unless-explicit; defaults are legacy analysis presets, not acquisition caps',
      methodology: methodologyBlock(),
    });
  }));

  publicRead('/api/availability', ah(async (req,res) => {
    res.setHeader('Cache-Control','private, no-store');
    for (const name of ['indicator','country','entityA','entityB','basis']) {
      if (req.query[name] != null && typeof req.query[name] !== 'string') throw httpError(400,'Availability parameters must be scalar strings.','INVALID_QUERY');
    }
    const metricKey = parseMetric(req.query.indicator);
    const h=handle(),target=activeTargetOf(shared);
    const result = await buildAvailability(h, {metricKey,country:req.query.country,
      entityA:req.query.entityA,entityB:req.query.entityB,basis:req.query.basis});
    res.json({...result,database:publicDatabaseTarget(target)});
  }));

  // ---------- yearly (canonical + legacy alias) ----------
  // GET /api/focus/yearly is the canonical generic focus-yearly route.
  // GET /api/india/gdp-ranking is a PERMANENT compatibility alias: same
  // handler, same implementation, same analytical fields. Omitted country
  // defaults to IND on both; explicit countries are validated identically.
  const handleYearly = ah(async (req, res) => {
    const h = handle();
    const startYear = parseYear(req.query.startYear, 'startYear');
    const endYear = parseYear(req.query.endYear, 'endYear');
    if (startYear !== undefined && endYear !== undefined && startYear > endYear) {
      throw httpError(400, 'Invalid range: startYear must not exceed endYear.', 'INVALID_RANGE');
    }
    const subject = parseOptionalSubject(req.query.subject);
    const result = await buildIndiaYearlyRows(h, {
      ...(startYear !== undefined ? { startYear } : {}),
      ...(endYear !== undefined ? { endYear } : {}),
      ...(subject ? { subject } : {}),
      focusIso3: await parseFocusCountry(h, req.query.country),
    });
    res.json({ ...result, methodology: methodologyBlock() });
  });
  app.get('/api/india/gdp-ranking', handleYearly);
  publicRead('/api/focus/yearly', handleYearly);

  // History is a bounded read of one serving snapshot, without rank work or
  // TTL engagement. The existing yearly endpoints retain their full contract.
  publicRead('/api/focus/history', ah(async (req, res) => {
    const { startYear, endYear, country, series } = req.query;
    if (![startYear, endYear].every((year) => typeof year === 'string' && /^\d{4}$/.test(year))) {
      throw httpError(400, 'History requires startYear and endYear as four-digit years.', 'INVALID_YEAR');
    }
    if (typeof series !== 'string' || series.length > 256 || (country !== undefined && typeof country !== 'string')) {
      throw httpError(400, 'Provide a country and comma-separated registered series.', 'INVALID_INDICATOR');
    }
    const data = await buildFocusHistory(handle(), {
      startYear: Number(startYear), endYear: Number(endYear),
      country: parseCountry(country), series: series.split(','),
      includeGrowth: req.query.growth === '1',
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json(data);
  }));


  // ---------- full level ranking ----------
  publicRead('/api/ranking', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator, METRIC_KEYS[0]);
    const year = parseYear(req.query.year, 'year');
    const result = await buildFullRanking(handle(), {
      metricKey,
      ...(year !== undefined ? { year } : {}),
      page: parsePositiveInt(req.query.page, 'page', { fallback: 1 }),
      pageSize: parsePositiveInt(req.query.pageSize, 'pageSize', { fallback: 50 }),
      search: req.query.search ?? '',
      focusIso3: await parseFocusCountry(handle(), req.query.country),
    });
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- rank verification ----------
  publicRead('/api/ranking/verify', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator, METRIC_KEYS[0]);
    const year = parseYear(req.query.year, 'year');
    const result = await buildRankVerification(handle(), {
      metricKey,
      ...(year !== undefined ? { year } : {}),
      focusIso3: await parseFocusCountry(handle(), req.query.country),
      neighbors: normalizeNeighborCount(req.query.neighbors),
    });
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- full YoY ranking ----------
  publicRead('/api/yoy-ranking', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator, METRIC_KEYS[0]);
    const year = parseYear(req.query.year, 'year');
    const result = await buildFullYoyRanking(handle(), {
      metricKey,
      ...(year !== undefined ? { year } : {}),
      page: parsePositiveInt(req.query.page, 'page', { fallback: 1 }),
      pageSize: parsePositiveInt(req.query.pageSize, 'pageSize', { fallback: 50 }),
      search: req.query.search ?? '',
      focusIso3: await parseFocusCountry(handle(), req.query.country),
    });
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- YoY verification ----------
  publicRead('/api/yoy-ranking/verify', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator, METRIC_KEYS[0]);
    const year = parseYear(req.query.year, 'year');
    const result = await buildYoyVerification(handle(), {
      metricKey,
      ...(year !== undefined ? { year } : {}),
      focusIso3: await parseFocusCountry(handle(), req.query.country),
      neighbors: normalizeNeighborCount(req.query.neighbors),
    });
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- rank-movement comparison (level, separate analytical layer) ----------
  publicRead('/api/comparison/level', ah(async (req, res) => {
    // No silent indicator default: the comparison must name its series.
    const metricKey = parseMetric(req.query.indicator);
    const yearA = parseYear(req.query.yearA, 'yearA');
    const yearB = parseYear(req.query.yearB, 'yearB');
    if (yearA === undefined || yearB === undefined) {
      throw httpError(400, 'Both yearA and yearB are required for a rank-movement comparison.', 'MISSING_YEAR');
    }
    // Optional point breaker: None (absent/empty/"none") preserves two-year mode.
    const rawMid = req.query.yearMid ?? req.query.breaker ?? req.query.pointBreaker ?? req.query.mid;
    let yearMid;
    if (rawMid === undefined || rawMid === null || String(rawMid).trim() === '' || String(rawMid).trim().toLowerCase() === 'none') {
      yearMid = undefined;
    } else {
      yearMid = parseYear(rawMid, 'yearMid');
    }
    const detail = String(req.query.detail ?? 'full').toLowerCase() === 'summary' ? 'summary' : 'full';
    // Ranking basis: per-capita level (default, backward-compatible) or
    // YoY % growth. Unknown values fail cleanly under INVALID_MODE.
    const mode = String(req.query.mode ?? 'level').toLowerCase();
    if (mode !== 'level' && mode !== 'yoy') {
      throw httpError(
        400,
        `Unknown comparison mode "${req.query.mode}". Valid modes: level, yoy.`,
        COMPARISON_ERROR_CODES.INVALID_MODE,
      );
    }
    const h = handle();
    const focusIso3 = await parseFocusCountry(h, req.query.country);
    const annual = req.query.annual === '1';
    const options = { metricKey, yearA, yearB, yearMid, focusIso3, detail, annual };
    const buildComparison = mode === 'yoy' ? buildGrowthComparisonResponse : buildLevelComparisonResponse;
    let result;
    if (annual && Math.abs(yearB - yearA) < 100) {
      const tx = await h.transaction('read');
      try {
        result = await buildComparison(tx, options);
        if (mode === 'level' && result.comparison?.available) {
          const indicator = await getIndicatorByMetricKey(tx, metricKey);
          const rows = await getCountryObservationsRange(tx, indicator.id, focusIso3,
            Math.min(yearA, yearB), Math.max(yearA, yearB));
          result.annualLevels = rows.map(({ year, value }) => ({ year, value }));
          const values = new Map(rows.map(({ year, value }) => [year, value]));
          const metric = METRICS[metricKey];
          const transform = metric.observationType === 'RATE' || metric.observationType === 'RATIO'
            ? TRANSFORMS.PERCENTAGE_POINT_CHANGE : metric.observationType === 'INDEX'
              ? TRANSFORMS.INDEX_POINT_CHANGE : TRANSFORMS.ABSOLUTE_CHANGE;
          const periods = yearMid == null ? [[yearA, yearB]] : [[yearA, yearMid], [yearMid, yearB], [yearA, yearB]];
          result.levelChanges = periods.map(([start, end]) => {
            const change = computeTransform(metric, transform, { a: values.get(start), b: values.get(end) });
            return { start, end, value: change.computable ? change.value : null, unit: change.unit };
          });
        }
      } finally {
        tx.close();
      }
    } else {
      result = await buildComparison(h, options);
    }
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- generic entity comparison (Phase 4) ----------
  // Entities are validated specs ("country:IND", "aggregate:WLD",
  // "group:IND,CHN"); capability (entity types + metric semantics +
  // operation) is enforced in the service with explicit reason codes.
  // No silent indicator default: the comparison must name its series.
  publicRead('/api/compare', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator);
    const yearA = parseYear(req.query.yearA, 'yearA');
    if (yearA === undefined) {
      throw httpError(400, 'yearA is required for a comparison.', 'MISSING_YEAR');
    }
    const rawB = req.query.yearB;
    const yearB = rawB === undefined || rawB === null || String(rawB).trim() === '' ? undefined : parseYear(rawB, 'yearB');
    const rawC = req.query.yearC;
    const yearC = rawC === undefined || rawC === null || String(rawC).trim() === '' ? undefined : parseYear(rawC, 'yearC');
    const result = await buildCompareResponse(handle(), {
      entityA: req.query.entityA,
      entityB: req.query.entityB,
      ...(req.query.labelA !== undefined ? { labelA: req.query.labelA } : {}),
      ...(req.query.labelB !== undefined ? { labelB: req.query.labelB } : {}),
      metricKey,
      ...(req.query.basis !== undefined ? { basis: String(req.query.basis) } : {}),
      yearA,
      ...(yearB !== undefined ? { yearB } : {}),
      ...(yearC !== undefined ? { yearC } : {}),
      ...(req.query.operation !== undefined ? { operation: String(req.query.operation) } : {}),
      ...(req.query.groupMode !== undefined ? { groupMode: String(req.query.groupMode) } : {}),
    });
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- entity discovery (Phase 4, read-only) ----------
  // Countries and official aggregates come from stored World Bank metadata —
  // never hard-coded lists. Optional indicator (+year) annotates each entity
  // with stored-data presence for capability-driven pickers.
  publicRead('/api/entities', ah(async (req, res) => {
    const h = handle();
    const type = String(req.query.type ?? 'country').toLowerCase();
    if (type !== 'country' && type !== 'aggregate' && type !== 'all') {
      throw httpError(400, `Unknown entity type "${req.query.type}". Expected "country", "aggregate" or "all".`, 'INVALID_ENTITY');
    }
    const search = String(req.query.search ?? '').trim().toLowerCase();
    const page = parsePositiveInt(req.query.page, 'page', { fallback: 1 });
    const pageSize = parsePositiveInt(req.query.pageSize, 'pageSize', { fallback: 50, max: 500 });
    let observed = null;
    if (req.query.indicator !== undefined && req.query.indicator !== null && String(req.query.indicator).trim() !== '') {
      const metricKey = parseMetric(req.query.indicator);
      const indicator = await getIndicatorByMetricKey(h, metricKey);
      if (indicator) {
        const rawYear = req.query.year;
        const year = rawYear === undefined || rawYear === null || String(rawYear).trim() === '' ? null : parseYear(rawYear, 'year');
        observed = await getObservedCountryIds(h, indicator.id, year);
      } else {
        observed = new Set();
      }
    }
    const includeAggregates = type !== 'country';
    const onlyAggregates = type === 'aggregate';
    const rows = (await listCountries(h, { includeAggregates }))
      .filter((c) => !onlyAggregates || c.is_aggregate === 1)
      .filter(
        (c) =>
          search === '' ||
          String(c.name ?? '').toLowerCase().includes(search) ||
          String(c.iso3 ?? '').toLowerCase().includes(search) ||
          String(c.id ?? '').toLowerCase().includes(search),
      )
      .map((c) => ({
        iso3: c.iso3 ?? c.id,
        name: c.name,
        kind: c.is_aggregate === 1 ? 'wb_aggregate' : 'country',
        region: c.region ?? null,
        ...(observed !== null ? { hasData: observed.has(String(c.iso3 ?? c.id).toUpperCase()) } : {}),
      }));
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    const current = Math.max(1, Math.min(pages, page));
    const start = (current - 1) * pageSize;
    res.json({
      type,
      search: String(req.query.search ?? ''),
      count: rows.length,
      page: current,
      pageSize,
      pages,
      entities: rows.slice(start, start + pageSize),
      methodology: methodologyBlock(),
    });
  }));

  // ---------- custom group evaluation preview (Phase 4, read-only) ----------
  // Validates a request-defined member set and reports capability + coverage
  // without performing a comparison. Groups are never persisted.
  publicRead('/api/groups/evaluate', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator);
    const rawA = req.query.yearA;
    const rawB = req.query.yearB;
    const yearA = rawA === undefined || rawA === null || String(rawA).trim() === '' ? undefined : parseYear(rawA, 'yearA');
    const yearB = rawB === undefined || rawB === null || String(rawB).trim() === '' ? undefined : parseYear(rawB, 'yearB');
    const result = await buildGroupEvaluation(handle(), {
      members: req.query.members,
      ...(req.query.label !== undefined ? { label: req.query.label } : {}),
      metricKey,
      ...(yearA !== undefined ? { yearA } : {}),
      ...(yearB !== undefined ? { yearB } : {}),
    });
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- period summary (Phase 7C-3 exposure of 7C-1 methodology) ----------
  // Thin read-only exposure of the frozen period primitives: single-period
  // SUM/AVG over [startYear, endYear) with strict completeness. No new math
  // here — buildPeriodSummary owns the contract; the route only validates
  // request shape (unknown metric/operation/years fail closed with 400).
  publicRead('/api/periods/summary', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator);
    const startYear = parseYear(req.query.startYear, 'startYear');
    const endYear = parseYear(req.query.endYear, 'endYear');
    if (startYear === undefined || endYear === undefined) {
      throw httpError(400, 'startYear and endYear are required for a period summary.', 'MISSING_YEAR');
    }
    const rawOp = req.query.operation;
    const operation = rawOp === undefined || rawOp === null || String(rawOp).trim() === '' ? 'SUM' : String(rawOp).trim().toUpperCase();
    if (operation !== 'SUM' && operation !== 'AVG') {
      throw httpError(400, `Unknown period operation "${req.query.operation}". Expected SUM or AVG.`, 'INVALID_OPERATION');
    }
    const result = await buildPeriodSummary(handle(), {
      metricKey,
      startYear,
      endYear,
      operation,
      focusIso3: await parseFocusCountry(handle(), req.query.country),
    });
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- Prices movement (canonical 8-basis methodology) ----------
  // Prices-only: CPI Index (2 bases), CPI Inflation (3), GDP-deflator (3).
  // Uses S+1..E for inflation/deflator average+cumulative and endpoint-only
  // for CPI period change — never the generic [S,E) flow interval.
  // GDP/GDP-per-capita paths are untouched.
  publicRead('/api/movement/prices', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator ?? req.query.metric);
    if (!isPricesMetric(metricKey)) {
      throw httpError(
        400,
        `Metric "${metricKey}" is not a Prices metric. Valid Prices keys: inflation_cpi_index, inflation_cpi, inflation_deflator.`,
        'INVALID_METRIC',
      );
    }
    const yearA = parseYear(req.query.yearA, 'yearA');
    const yearB = parseYear(req.query.yearB, 'yearB');
    if (yearA === undefined || yearB === undefined) {
      throw httpError(400, 'Both yearA and yearB are required for a Prices movement comparison.', 'MISSING_YEAR');
    }
    const rawMid = req.query.yearMid ?? req.query.breaker ?? req.query.pointBreaker ?? req.query.mid;
    let yearMid;
    if (rawMid === undefined || rawMid === null || String(rawMid).trim() === '' || String(rawMid).trim().toLowerCase() === 'none') {
      yearMid = undefined;
    } else {
      yearMid = parseYear(rawMid, 'yearMid');
    }
    const rawBasis = req.query.basis;
    const basis = rawBasis === undefined || rawBasis === null || String(rawBasis).trim() === '' ? undefined : String(rawBasis).trim();
    if (basis !== undefined && !basesForMetric(metricKey).includes(basis)) {
      throw httpError(
        400,
        `Unknown Prices basis "${rawBasis}" for ${metricKey}. Valid: ${basesForMetric(metricKey).join(', ')}.`,
        'INVALID_BASIS',
      );
    }
    const groupType = req.query.groupType ?? req.query.group_type ?? null;
    const groupValue = req.query.group ?? req.query.groupValue ?? req.query.group_value ?? null;
    try {
      const result = await buildPricesMovement(handle(), {
        metricKey,
        annual: req.query.annual === '1',
        ...(basis !== undefined ? { basis } : {}),
        yearA,
        yearB,
        ...(yearMid !== undefined ? { yearMid } : {}),
        focusIso3: await parseFocusCountry(handle(), req.query.country),
        ...(groupType || groupValue ? { group: { type: groupType ? String(groupType) : null, value: groupValue ? String(groupValue) : 'All' } } : {}),
      });
      res.json({ ...result, methodology: methodologyBlock() });
    } catch (e) {
      if (e && e.code && Object.values(PRICES_ERROR_CODES).includes(e.code)) {
        throw httpError(e.httpStatus ?? 400, e.message, e.code);
      }
      throw e;
    }
  }));

  // ---------- Prices country-group discovery (dynamic, no hardcoding) ----------
  publicRead('/api/prices/country-groups', ah(async (req, res) => {
    const result = await listPriceCountryGroups(handle());
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- Trade movement (canonical 4+4-basis methodology) ----------
  // Trade-only: annual value, CAGR, inclusive period total (S..E),
  // inclusive period average. Never the generic [S,E) flow interval and
  // never the Prices S+1..E inflation interval. GDP/Prices paths untouched.
  publicRead('/api/movement/trade', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator ?? req.query.metric);
    if (!isTradeMetric(metricKey)) {
      throw httpError(
        400,
        `Metric "${metricKey}" is not a Trade metric. Valid Trade keys: exports_current, imports_current.`,
        'INVALID_METRIC',
      );
    }
    const yearA = parseYear(req.query.yearA, 'yearA');
    const yearB = parseYear(req.query.yearB, 'yearB');
    if (yearA === undefined || yearB === undefined) {
      throw httpError(400, 'Both yearA and yearB are required for a Trade movement comparison.', 'MISSING_YEAR');
    }
    const rawMid = req.query.yearMid ?? req.query.breaker ?? req.query.pointBreaker ?? req.query.mid;
    let yearMid;
    if (rawMid === undefined || rawMid === null || String(rawMid).trim() === '' || String(rawMid).trim().toLowerCase() === 'none') {
      yearMid = undefined;
    } else {
      yearMid = parseYear(rawMid, 'yearMid');
    }
    const rawBasis = req.query.basis;
    const basis = rawBasis === undefined || rawBasis === null || String(rawBasis).trim() === '' ? undefined : String(rawBasis).trim();
    if (basis !== undefined && !tradeBasesForMetric(metricKey).includes(basis)) {
      throw httpError(
        400,
        `Unknown Trade basis "${rawBasis}" for ${metricKey}. Valid: ${tradeBasesForMetric(metricKey).join(', ')}.`,
        'INVALID_BASIS',
      );
    }
    const groupType = req.query.groupType ?? req.query.group_type ?? null;
    const groupValue = req.query.group ?? req.query.groupValue ?? req.query.group_value ?? null;
    try {
      const result = await buildTradeMovement(handle(), {
        metricKey,
        annual: req.query.annual === '1',
        ...(basis !== undefined ? { basis } : {}),
        yearA,
        yearB,
        ...(yearMid !== undefined ? { yearMid } : {}),
        focusIso3: await parseFocusCountry(handle(), req.query.country),
        ...(groupType || groupValue ? { group: { type: groupType ? String(groupType) : null, value: groupValue ? String(groupValue) : 'All' } } : {}),
      });
      res.json({ ...result, methodology: methodologyBlock() });
    } catch (e) {
      if (e && e.code && Object.values(TRADE_ERROR_CODES).includes(e.code)) {
        throw httpError(e.httpStatus ?? 400, e.message, e.code);
      }
      throw e;
    }
  }));

  // ---------- Trade country-group discovery (dynamic, no hardcoding) ----------
  publicRead('/api/trade/country-groups', ah(async (req, res) => {
    const result = await listTradeCountryGroups(handle());
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- Capital Flow movement (canonical 3+3-basis methodology) ----------
  // Capital-only: annual, cumulative/average over S+1..E, cumulative FDI/GDP
  // from FDI+GDP legs. Never Trade S..E, never [S,E), never % growth.
  // GDP/Prices/Trade paths untouched.
  publicRead('/api/movement/capital', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator ?? req.query.metric);
    if (!isCapitalMetric(metricKey)) {
      throw httpError(
        400,
        `Metric "${metricKey}" is not a Capital Flow metric. Valid Capital keys: fdi_inflows, fdi_inflows_pct_gdp.`,
        'INVALID_METRIC',
      );
    }
    const yearA = parseYear(req.query.yearA, 'yearA');
    const yearB = parseYear(req.query.yearB, 'yearB');
    if (yearA === undefined || yearB === undefined) {
      throw httpError(400, 'Both yearA and yearB are required for a Capital Flow movement comparison.', 'MISSING_YEAR');
    }
    const rawMid = req.query.yearMid ?? req.query.breaker ?? req.query.pointBreaker ?? req.query.mid;
    let yearMid;
    if (rawMid === undefined || rawMid === null || String(rawMid).trim() === '' || String(rawMid).trim().toLowerCase() === 'none') {
      yearMid = undefined;
    } else {
      yearMid = parseYear(rawMid, 'yearMid');
    }
    const rawBasis = req.query.basis;
    const basis = rawBasis === undefined || rawBasis === null || String(rawBasis).trim() === '' ? undefined : String(rawBasis).trim();
    if (basis !== undefined && !capitalBasesForMetric(metricKey).includes(basis)) {
      throw httpError(
        400,
        `Unknown Capital Flow basis "${rawBasis}" for ${metricKey}. Valid: ${capitalBasesForMetric(metricKey).join(', ')}.`,
        'INVALID_BASIS',
      );
    }
    const groupType = req.query.groupType ?? req.query.group_type ?? null;
    const groupValue = req.query.group ?? req.query.groupValue ?? req.query.group_value ?? null;
    try {
      const result = await buildCapitalMovement(handle(), {
        metricKey,
        annual: req.query.annual === '1',
        ...(basis !== undefined ? { basis } : {}),
        yearA,
        yearB,
        ...(yearMid !== undefined ? { yearMid } : {}),
        focusIso3: await parseFocusCountry(handle(), req.query.country),
        ...(groupType || groupValue ? { group: { type: groupType ? String(groupType) : null, value: groupValue ? String(groupValue) : 'All' } } : {}),
      });
      res.json({ ...result, methodology: methodologyBlock() });
    } catch (e) {
      if (e && e.code && Object.values(CAPITAL_ERROR_CODES).includes(e.code)) {
        throw httpError(e.httpStatus ?? 400, e.message, e.code);
      }
      throw e;
    }
  }));

  // ---------- Capital Flow country-group discovery (dynamic, no hardcoding) ----------
  publicRead('/api/capital/country-groups', ah(async (req, res) => {
    const result = await listCapitalCountryGroups(handle());
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- Exchange Rate movement (canonical 3-basis methodology) ----------
  // FX-only: annual level (never ranked), annual change (t-1/t), period
  // change (endpoints S/E) with display-only CAGR. LOO median benchmark.
  // GDP/Prices/Trade/Capital paths untouched.
  publicRead('/api/movement/fx', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator ?? req.query.metric);
    if (!isFxMetric(metricKey)) {
      throw httpError(
        400,
        `Metric "${metricKey}" is not an Exchange Rate metric. Valid Exchange Rate keys: fx_official.`,
        'INVALID_METRIC',
      );
    }
    const yearA = parseYear(req.query.yearA, 'yearA');
    const yearB = parseYear(req.query.yearB, 'yearB');
    if (yearA === undefined || yearB === undefined) {
      throw httpError(400, 'Both yearA and yearB are required for an Exchange Rate movement comparison.', 'MISSING_YEAR');
    }
    const rawMid = req.query.yearMid ?? req.query.breaker ?? req.query.pointBreaker ?? req.query.mid;
    let yearMid;
    if (rawMid === undefined || rawMid === null || String(rawMid).trim() === '' || String(rawMid).trim().toLowerCase() === 'none') {
      yearMid = undefined;
    } else {
      yearMid = parseYear(rawMid, 'yearMid');
    }
    const rawBasis = req.query.basis;
    const basis = rawBasis === undefined || rawBasis === null || String(rawBasis).trim() === '' ? undefined : String(rawBasis).trim();
    if (basis !== undefined && !fxBasesForMetric(metricKey).includes(basis)) {
      throw httpError(
        400,
        `Unknown Exchange Rate basis "${rawBasis}" for ${metricKey}. Valid: ${fxBasesForMetric(metricKey).join(', ')}.`,
        'INVALID_BASIS',
      );
    }
    const groupType = req.query.groupType ?? req.query.group_type ?? null;
    const groupValue = req.query.group ?? req.query.groupValue ?? req.query.group_value ?? null;
    try {
      const result = await buildFxMovement(handle(), {
        metricKey,
        annual: req.query.annual === '1',
        ...(basis !== undefined ? { basis } : {}),
        yearA,
        yearB,
        ...(yearMid !== undefined ? { yearMid } : {}),
        focusIso3: await parseFocusCountry(handle(), req.query.country),
        ...(groupType || groupValue ? { group: { type: groupType ? String(groupType) : null, value: groupValue ? String(groupValue) : 'All' } } : {}),
      });
      res.json({ ...result, methodology: methodologyBlock() });
    } catch (e) {
      if (e && e.code && Object.values(FX_ERROR_CODES).includes(e.code)) {
        throw httpError(e.httpStatus ?? 400, e.message, e.code);
      }
      throw e;
    }
  }));

  // ---------- Exchange Rate country-group discovery (dynamic, no hardcoding) ----------
  publicRead('/api/fx/country-groups', ah(async (req, res) => {
    const result = await listFxCountryGroups(handle());
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- External Sector movement (canonical 3/3/4-basis methodology) ----------
  // External-only: CA/GDP ratios from CA+GDP legs, reserves stock/endpoints/
  // coverage, remittance flows + intensity. S+1..E for flow sequences,
  // endpoints for reserve change. Other families untouched.
  publicRead('/api/movement/external', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator ?? req.query.metric);
    if (!isExternalMetric(metricKey)) {
      throw httpError(
        400,
        `Metric "${metricKey}" is not an External Sector metric. Valid External keys: current_account, reserves_ex_gold, remittances_received.`,
        'INVALID_METRIC',
      );
    }
    const yearA = parseYear(req.query.yearA, 'yearA');
    const yearB = parseYear(req.query.yearB, 'yearB');
    if (yearA === undefined || yearB === undefined) {
      throw httpError(400, 'Both yearA and yearB are required for an External Sector movement comparison.', 'MISSING_YEAR');
    }
    const rawMid = req.query.yearMid ?? req.query.breaker ?? req.query.pointBreaker ?? req.query.mid;
    let yearMid;
    if (rawMid === undefined || rawMid === null || String(rawMid).trim() === '' || String(rawMid).trim().toLowerCase() === 'none') {
      yearMid = undefined;
    } else {
      yearMid = parseYear(rawMid, 'yearMid');
    }
    const rawBasis = req.query.basis;
    const basis = rawBasis === undefined || rawBasis === null || String(rawBasis).trim() === '' ? undefined : String(rawBasis).trim();
    if (basis !== undefined && !externalBasesForMetric(metricKey).includes(basis)) {
      throw httpError(
        400,
        `Unknown External Sector basis "${rawBasis}" for ${metricKey}. Valid: ${externalBasesForMetric(metricKey).join(', ')}.`,
        'INVALID_BASIS',
      );
    }
    const groupType = req.query.groupType ?? req.query.group_type ?? null;
    const groupValue = req.query.group ?? req.query.groupValue ?? req.query.group_value ?? null;
    const annual = req.query.annual === '1';
    const h = handle();
    const tx = annual ? await h.transaction('read') : null;
    try {
      const result = await buildExternalMovement(tx ?? h, {
        metricKey,
        annual,
        ...(basis !== undefined ? { basis } : {}),
        yearA,
        yearB,
        ...(yearMid !== undefined ? { yearMid } : {}),
        focusIso3: await parseFocusCountry(tx ?? h, req.query.country),
        ...(groupType || groupValue ? { group: { type: groupType ? String(groupType) : null, value: groupValue ? String(groupValue) : 'All' } } : {}),
      });
      res.json({ ...result, methodology: methodologyBlock() });
    } catch (e) {
      if (e && e.code && Object.values(EXTERNAL_ERROR_CODES).includes(e.code)) {
        throw httpError(e.httpStatus ?? 400, e.message, e.code);
      }
      throw e;
    } finally {
      tx?.close();
    }
  }));

  // ---------- External Sector country-group discovery (dynamic, no hardcoding) ----------
  publicRead('/api/external/country-groups', ah(async (req, res) => {
    const result = await listExternalCountryGroups(handle());
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- Population movement (canonical 3-basis methodology) ----------
  // Population-only: annual stock, endpoint absolute change, endpoint %
  // growth with display-only CAGR. Stock semantics: never summed/averaged.
  // Other families untouched.
  publicRead('/api/movement/population', ah(async (req, res) => {
    const metricKey = parseMetric(req.query.indicator ?? req.query.metric);
    if (!isPopulationMetric(metricKey)) {
      throw httpError(
        400,
        `Metric "${metricKey}" is not a Population metric. Valid Population keys: population_total.`,
        'INVALID_METRIC',
      );
    }
    const yearA = parseYear(req.query.yearA, 'yearA');
    const yearB = parseYear(req.query.yearB, 'yearB');
    if (yearA === undefined || yearB === undefined) {
      throw httpError(400, 'Both yearA and yearB are required for a Population movement comparison.', 'MISSING_YEAR');
    }
    const rawMid = req.query.yearMid ?? req.query.breaker ?? req.query.pointBreaker ?? req.query.mid;
    let yearMid;
    if (rawMid === undefined || rawMid === null || String(rawMid).trim() === '' || String(rawMid).trim().toLowerCase() === 'none') {
      yearMid = undefined;
    } else {
      yearMid = parseYear(rawMid, 'yearMid');
    }
    const rawBasis = req.query.basis;
    const basis = rawBasis === undefined || rawBasis === null || String(rawBasis).trim() === '' ? undefined : String(rawBasis).trim();
    if (basis !== undefined && !populationBasesForMetric(metricKey).includes(basis)) {
      throw httpError(
        400,
        `Unknown Population basis "${rawBasis}" for ${metricKey}. Valid: ${populationBasesForMetric(metricKey).join(', ')}.`,
        'INVALID_BASIS',
      );
    }
    const groupType = req.query.groupType ?? req.query.group_type ?? null;
    const groupValue = req.query.group ?? req.query.groupValue ?? req.query.group_value ?? null;
    try {
      const result = await buildPopulationMovement(handle(), {
        metricKey,
        annual: req.query.annual === '1',
        ...(basis !== undefined ? { basis } : {}),
        yearA,
        yearB,
        ...(yearMid !== undefined ? { yearMid } : {}),
        focusIso3: await parseFocusCountry(handle(), req.query.country),
        ...(groupType || groupValue ? { group: { type: groupType ? String(groupType) : null, value: groupValue ? String(groupValue) : 'All' } } : {}),
      });
      res.json({ ...result, methodology: methodologyBlock() });
    } catch (e) {
      if (e && e.code && Object.values(POPULATION_ERROR_CODES).includes(e.code)) {
        throw httpError(e.httpStatus ?? 400, e.message, e.code);
      }
      throw e;
    }
  }));

  // ---------- Population country-group discovery (dynamic, no hardcoding) ----------
  publicRead('/api/population/country-groups', ah(async (req, res) => {
    const result = await listPopulationCountryGroups(handle());
    res.json({ ...result, methodology: methodologyBlock() });
  }));

  // ---------- coverage (+ changing-totals explanation) ----------
  publicRead('/api/coverage', ah(async (req, res) => {
    const h = handle();
    const year = parseYear(req.query.year, 'year');
    const subject = parseOptionalSubject(req.query.subject);
    const panel = await buildCoveragePanel(h, {
      ...(year !== undefined ? { year } : {}),
      ...(subject ? { subject } : {}),
      focusIso3: await parseFocusCountry(handle(), req.query.country),
    });
    const yoyPanel = await buildYoyCoveragePanel(h, {
      ...(year !== undefined ? { year } : {}),
      ...(subject ? { subject } : {}),
      focusIso3: await parseFocusCountry(handle(), req.query.country),
    });

    let explanation = null;
    const fromYear = parseYear(req.query.fromYear, 'fromYear');
    const toYear = parseYear(req.query.toYear, 'toYear');
    if (fromYear !== undefined || toYear !== undefined) {
      if (fromYear === undefined || toYear === undefined) {
        throw httpError(400, 'Both fromYear and toYear are required for a changing-totals explanation.', 'INVALID_RANGE');
      }
      const metricKey = parseMetric(req.query.indicator, METRIC_KEYS[0]);
      explanation = await explainTotalChange(h, {
        metricKey,
        fromYear,
        toYear,
        focusIso3: await parseFocusCountry(handle(), req.query.country),
      });
    }

    res.json({ ...panel, yoy: yoyPanel, explanation, methodology: methodologyBlock() });
  }));

  // ---------- raw observations with provenance ----------
  publicRead('/api/observations', ah(async (req, res) => {
    const h = handle();
    const metricKey = parseMetric(req.query.indicator);
    const year = parseYear(req.query.year, 'year');
    if (year === undefined) {
      throw httpError(400, 'Missing year. Observations are addressed by indicator and year.', 'MISSING_YEAR');
    }
    if(req.query.audit!==undefined && req.query.audit!=='1')throw httpError(400,'audit must be 1 when supplied.','INVALID_QUERY');
    if(req.query.audit==='1') {
      if(typeof req.query.country!=='string'||!req.query.country)throw httpError(400,'Atomic audit requires a country.','MISSING_COUNTRY');
      const auditTarget=activeTargetOf(shared);
      const tx=await h.transaction('read');
      try {
        const iso3=await parseFocusCountry(tx,req.query.country),state=await getDatasetState(tx);
        const indicator=await getIndicatorByMetricKey(tx,metricKey),meta=await getCountry(tx,iso3);
        const row=indicator?await getObservation(tx,iso3,indicator.id,year):null;
        const yearly=await buildIndiaYearlyRows(tx,{startYear:year,endYear:year,subject:getMetric(metricKey).subject,focusIso3:iso3});
        return res.json({auditSnapshot:true,source:"World Bank WDI",methodology:methodologyBlock(),database:publicDatabaseTarget(auditTarget),generation:{contentVersion:state?.contentVersion??null,runId:state?.updatedRunId??null},
          metadata:{source:SOURCE_INFO,apiBaseUrl:config.worldBank.baseUrl,indicators:await listIndicators(tx),universe:{total:await countAllCountries(tx),eligible:await countEligibleCountries(tx)},methodology:methodologyBlock()},
          observation:{available:Boolean(row),metric:getMetric(metricKey),year,country:{iso3,name:meta?.name??null},observation:row?{value:row.value,valueRaw:row.value_raw,wbLastUpdated:row.wb_last_updated,fetchedAt:row.fetched_at}:null,methodology:methodologyBlock()},
          yearly});
      }finally{tx.close();}
    }
    const indicator = await getIndicatorByMetricKey(h, metricKey);
    if (!indicator) {
      return res.json({
        available: false,
        reason: 'metric_not_ingested',
        metric: getMetric(metricKey),
        year,
        observations: [],
        methodology: methodologyBlock(),
      });
    }

    const country = req.query.country;
    if (country !== undefined && country !== null && country !== '') {
      const iso3 = await parseFocusCountry(h, country);
      const row = await getObservation(h, iso3, indicator.id, year);
      const meta = await getCountry(h, iso3);
      return res.json({
        available: Boolean(row),
        metric: getMetric(metricKey),
        year,
        country: { iso3, name: meta?.name ?? null, isAggregate: meta ? meta.is_aggregate === 1 : null },
        observation: row
          ? {
              value: row.value,
              valueRaw: row.value_raw ?? String(row.value),
              wbLastUpdated: row.wb_last_updated ?? null,
              fetchedAt: row.fetched_at ?? null,
            }
          : null,
        provenance: {
          note: 'SOURCE OBSERVATION (World Bank WDI) — not a calculated result. Absence of a row means no stored observation; missing data is never zero.',
        },
        methodology: methodologyBlock(),
      });
    }

    const rows = (await getEligibleObservations(h, indicator.id, year)).map((r) => ({
      iso3: r.iso3,
      country: r.name,
      value: r.value,
      valueRaw: r.valueRaw ?? String(r.value),
    }));
    res.json({
      available: rows.length > 0,
      metric: getMetric(metricKey),
      year,
      count: rows.length,
      observations: rows,
      methodology: methodologyBlock(),
    });
  }));

  // ---------- countries ----------
  publicRead('/api/countries', ah(async (req, res) => {
    const h = handle();
    const include = String(req.query.includeAggregates ?? 'true').toLowerCase();
    const includeAggregates = !['0', 'false', 'no'].includes(include);
    const rows = await listCountries(h, { includeAggregates });
    res.json({
      count: rows.length,
      eligibleCount: await countEligibleCountries(h),
      aggregateCount: await countAggregateCountries(h),
      totalCount: await countAllCountries(h),
      countries: rows.map((c) => ({
        id: c.id,
        iso3: c.iso3,
        iso2: c.iso2 ?? null,
        name: c.name,
        region: c.region,
        regionId: c.region_id,
        isAggregate: c.is_aggregate === 1,
        aggregateReason: c.aggregate_reason ?? null,
      })),
      methodology: methodologyBlock(),
    });
  }));

  // ---------- metadata / audit ----------
  // Legacy contract, frozen: expectedIndicators and subjects describe the
  // production-enabled universe only, so Phase-2 disabled definitions cannot
  // alter a single field of this response. Rich semantic metadata lives on
  // the new GET /api/indicators endpoint instead (guardrails §26).
  publicRead('/api/metadata', ah(async (req, res) => {
    const h = handle();
    res.json({
      source: SOURCE_INFO,
      apiBaseUrl: config.worldBank.baseUrl,
      indicators: await listIndicators(h),
      expectedIndicators: PRODUCTION_METRIC_KEYS.map((k) => getMetric(k)),
      subjects: describeSubjects().map((subject) => ({
        ...subject,
        metrics: subject.metricKeys.map((key) => describeMetric(METRICS[key])),
      })),
      universe: {
        total: await countAllCountries(h),
        eligible: await countEligibleCountries(h),
        aggregates: await countAggregateCountries(h),
      },
      years: await getCachedAvailableYears(h),
      methodology: methodologyBlock(),
    });
  }));

  // ---------- measure catalog (Phase 2: semantic metadata, read-only) ----------
  // Exposes the full DEFINED registry: production metrics plus disabled
  // future definitions with their lifecycle state. No World Bank fetching, no
  // ingestion, no calculations, no secrets — metadata display only. Future
  // capability-driven UI (Phase 4/6) gates on these flags; legacy clients
  // keep using /api/metadata, which is unchanged above.
  publicRead('/api/indicators', ah(async (req, res) => {
    const h = handle();
    // One batched read for every ingested flag below (never per-metric queries).
    const ingestedKeys = new Set((await listIndicators(h)).map((r) => r.metric_key));
    const isIngested = (key) => ingestedKeys.has(key);
    const production = PRODUCTION_METRIC_KEYS.map((key) => ({
      ...describeMeasure(getDefinedMetric(key)),
      lifecycle: 'PRODUCTION',
      productionEnabled: true,
      ingested: isIngested(key),
      historyGrowth: supportsHistoryGrowth(getDefinedMetric(key)),
      // Additive Prices basis catalog (does not alter frozen fields above).
      ...(isPricesMetric(key) ? { pricesBases: basesForMetric(key).map((b) => ({ ...PRICES_BASIS_INFO_REF[b] })) } : {}),
      // Additive Trade basis catalog (does not alter frozen fields above).
      ...(isTradeMetric(key) ? { tradeBases: tradeBasesForMetric(key).map((b) => ({ ...TRADE_BASIS_INFO_REF[b] })) } : {}),
      // Additive Capital Flow basis catalog (does not alter frozen fields above).
      ...(isCapitalMetric(key) ? { capitalBases: capitalBasesForMetric(key).map((b) => ({ ...CAPITAL_BASIS_INFO_REF[b] })) } : {}),
      // Additive Exchange Rate basis catalog (does not alter frozen fields above).
      ...(isFxMetric(key) ? { fxBases: fxBasesForMetric(key).map((b) => ({ ...FX_BASIS_INFO_REF[b] })) } : {}),
      // Additive External Sector basis catalog (does not alter frozen fields above).
      ...(isExternalMetric(key) ? { externalBases: externalBasesForMetric(key).map((b) => ({ ...EXTERNAL_BASIS_INFO_REF[b] })) } : {}),
      // Additive Population basis catalog (does not alter frozen fields above).
      ...(isPopulationMetric(key) ? { populationBases: populationBasesForMetric(key).map((b) => ({ ...POPULATION_BASIS_INFO_REF[b] })) } : {}),
    }));
    const defined = FUTURE_METRIC_KEYS.map((key) => ({
      ...describeMeasure(getDefinedMetric(key)),
      productionEnabled: false,
      ingested: isIngested(key),
    }));
    res.json({
      count: production.length + defined.length,
      productionCount: production.length,
      definedCount: defined.length,
      production,
      defined,
      subjects: describeSubjects(),
      methodology: methodologyBlock(),
    });
  }));

  // ---------- data status ----------
  publicRead('/api/data-status', ah(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const h = handle();
    const target = activeTargetOf(shared);
    const cache = await getCacheStatus(h);
    let lock = null;
    try {
      lock = await getRefreshLockState(h);
      // Update 012 (F05): additive lease diagnostics (internal timestamps
      // only) so an interrupted-refresh delay is explainable from status:
      // age + remaining lease + expiry. The lease is never shortened and
      // mutual exclusion is unchanged; reads never consult this field.
      if (lock?.locked) {
        const updatedMs = Date.parse(lock.updatedAt ?? '');
        if (Number.isFinite(updatedMs)) {
          const nowMs = Date.now();
          lock = {
            ...lock,
            ageMs: Math.max(0, nowMs - updatedMs),
            leaseExpiresAt: new Date(updatedMs + REFRESH_LOCK_LEASE_MS).toISOString(),
            leaseRemainingMs: Math.max(0, updatedMs + REFRESH_LOCK_LEASE_MS - nowMs),
            leaseExpired: nowMs - updatedMs >= REFRESH_LOCK_LEASE_MS,
          };
        }
      }
    } catch {
      lock = null;
    }
    // Dataset fingerprint: identifies the published refresh generation
    // (latest success run). Additive and read-only; lets already-open UIs
    // detect a background TTL refresh completion without re-fetching data
    // blindly, and keys the integrity memo below.
    let fingerprint = null;
    try {
      fingerprint = await getDatasetFingerprint(h);
    } catch {
      fingerprint = null;
    }
    // Integrity is memoized by refresh generation (R-12): the published
    // dataset only changes inside a successful publish transaction, which
    // always advances the fingerprint. Rapid polls within one generation
    // reuse the verified report instead of rescanning full tables.
    // /api/integrity below stays uncached (explicit on-demand validation).
    //
    // Phase 7B split memo: the cheap battery (small-table checks) is keyed
    // by the latest success run; the expensive battery (observation-table
    // scans) by content_version, so unchanged refreshes reuse the verified
    // report instead of rescanning. Merged checks keep canonical order and
    // shape. Absent dataset_state falls back to the legacy single memo.
    let integrity = null;
    let generation = null;
    let capturedState = null;
    let capturedYears = null;
    try {
      const state = await getDatasetState(h);
      if(state) { capturedState=state;capturedYears=await getCachedAvailableYears(h,state);generation={contentVersion:state.contentVersion,runId:state.updatedRunId}; }
      if (state) {
        const cheap = await getCachedCheapIntegrity(
          cheapIntegrityKey(fingerprint?.runId),
          async () => {
            const checks = mergeIntegrityChecks(
              await runCheapIntegrityChecks(h),
              await runMetadataIntegrityChecks(h),
            );
            return { passed: checks.every((c) => c.status === 'pass'), checks };
          },
          h,
        );
        const expensive = await getCachedExpensiveIntegrity(
          // The key carries the derived vintage as well as the content
          // generation: the L.vintage_provenance check compares the derived
          // row with the stored observations, and the derived row can change
          // without the observations changing.
          expensiveIntegrityKey(state.contentVersion, state.maxWbLastUpdated),
          async () => {
            // Restart-safe shortcut (Phase 7B Part 6): when this exact
            // content generation already passed verification in a previous
            // process lifetime, the persisted deterministic checks are the
            // exact report — no rescan. The report is reusable only when it
            // was produced against the CURRENT derived vintage: a corrected
            // dataset_state row must be re-verified, not served from the memo.
            if (state.integrityVerifiedContentVersion === state.contentVersion) {
              const stored = parseStoredIntegrityChecks(state);
              if (stored && storedReportMatchesCurrentVintage(stored, state.maxWbLastUpdated)) {
                return { passed: stored.every((c) => c.status === 'pass'), checks: stored };
              }
            }
            const checks = await runExpensiveIntegrityChecks(h);
            return { passed: checks.every((c) => c.status === 'pass'), checks };
          },
          h,
        );
        const checks = mergeIntegrityChecks(cheap.report.checks, expensive.report.checks);
        const passed = cheap.report.passed && expensive.report.passed;
        integrity = {
          passed,
          checks: checks.map((c) => ({ check: c.check, status: c.status })),
        };
        // Ordinary GETs never persist verification, regardless of readOnly spelling.
        // The per-handle memo reuses the proof; persisted operator evidence can
        // still be consumed above when it belongs to this exact generation.
      } else {
        const key = integrityCacheKey(fingerprint);
        integrity = (
          await getCachedIntegrity(key, async () => {
            const report = await runIntegrityChecks(h);
            return { passed: report.passed, checks: report.checks.map((c) => ({ check: c.check, status: c.status })) };
          }, h)
        ).report;
      }
    } catch {
      integrity = { passed: false, error: 'Integrity verification unavailable.' };
    }
    // Phase 8E: persisted terminal refresh summary + enriched history.
    // Metadata-only (fetch_runs tiny-table reads + pure-JS derivation; no
    // observation scan, no extra write, memoization untouched).
    let persistedRefresh = null;
    try {
      persistedRefresh = ['success','failed','partial'].includes(cache.lastRun?.status) ? cache.lastRun : await getLatestPersistedProgress(h);
    } catch {
      persistedRefresh = null;
    }
    const durationMsOf = (run) => {
      if (!run?.started_at) return null;
      const end = run.completed_at ?? null;
      if (!end) return null;
      const ms = new Date(end).getTime() - new Date(run.started_at).getTime();
      return Number.isFinite(ms) && ms >= 0 ? ms : null;
    };
    // Phase 8F: the visible history payload is EXACTLY the latest 5 runs.
    // Historical fetch_runs rows stay in the database; only this payload is
    // limited. lastRefresh above is the persisted terminal summary (separate).
    // Origin scheduling diagnostics are available in the administrative CLI;
    // the public status contract needs only the validated acquisition evidence.
    const publicRun = run => {
      const summary = parseProgressSummary(run?.progress_summary);
      if (!summary?.sourceCheck?.origin) return run;
      const sourceCheck = { ...summary.sourceCheck };
      delete sourceCheck.origin;
      return { ...run, progress_summary: JSON.stringify({ ...summary, sourceCheck }) };
    };
    let latestRuns = [];
    try {
      const rows = await listFetchRuns(h, 5);
      latestRuns = rows.map(publicRun).map((run) => {
        const summary = normalizeRefreshProgress(run);
        return {
          ...run,
          ...(run.status === 'partial' || run.status === 'failed' ? { rows_upserted: 0,
            planned_rows_upserted: summary?.timing?.plannedRowsUpserted ?? run.rows_upserted ?? 0 } : {}),
          duration_ms: durationMsOf(run),
          outcome: refreshRunOutcome(run, summary),
          summary_counts: summary?.counts ?? null,
        };
      });
    } catch {
      latestRuns = [];
    }
    let lastRefresh = null;
    if (persistedRefresh) {
      const summary = normalizeRefreshProgress(publicRun(persistedRefresh));
      lastRefresh = {
        runId: persistedRefresh.id,
        status: persistedRefresh.status,
        outcome: refreshRunOutcome(persistedRefresh, summary),
        trigger: persistedRefresh.trigger ?? null,
        startedAt: persistedRefresh.started_at ?? null,
        completedAt: persistedRefresh.completed_at ?? null,
        durationMs: durationMsOf(persistedRefresh),
        error: persistedRefresh.error_message ?? null,
        rowsRetrieved: persistedRefresh.rows_retrieved ?? null,
        rowsUpserted: persistedRefresh.status === 'success' ? persistedRefresh.rows_upserted ?? null : 0,
        rowsSkippedUnchanged: persistedRefresh.rows_skipped_unchanged ?? null,
        summary: summary ?? null,
      };
    }
    // Refresh outcome (Phase 8E terminal ledger): how many indicators were
    // CHECKED, how many actually carried CHANGED data, how many were
    // UNCHANGED and how many FAILED. "checked" is deliberately not the same
    // number as "changed": a successful check that proves every value
    // identical changes nothing. Additive; derived from the persisted
    // progress summary, never from a second source of truth.
    const outcomeCounts = lastRefresh?.summary?.counts ?? null;
    const refreshOutcome = outcomeCounts
      ? {
          checked: Math.max(0, (outcomeCounts.total ?? 0) - (outcomeCounts.notAttempted ?? 0)),
          updated: persistedRefresh.status === 'success' ? outcomeCounts.updated ?? 0 : 0,
          unchanged: outcomeCounts.unchanged ?? 0,
          failed: outcomeCounts.failed ?? 0,
          notAttempted: outcomeCounts.notAttempted ?? 0,
          total: outcomeCounts.total ?? 0,
        }
      : null;
    res.json({
      ...cache,
      lastRun: cache.lastRun ? { ...publicRun(cache.lastRun), outcome: refreshRunOutcome(cache.lastRun),
        ...(['partial','failed'].includes(cache.lastRun.status) ? { planned_rows_upserted: parseProgressSummary(cache.lastRun.progress_summary)?.timing?.plannedRowsUpserted ?? cache.lastRun.rows_upserted ?? 0, rows_upserted: 0 } : {}) } : null,
      observations: capturedState?.observationCount??cache.observations,
      empty: capturedState ? capturedState.observationCount===0:cache.empty,
      capabilities: { publicReadApiEnabled: config.publicReadApiEnabled },
      generation,
      // Authoritative upstream World Bank vintage: MAX(wb_last_updated)
      // across stored observations (each row carries the WDI `lastupdated`
      // from its own retrieval). Distinct from lastSuccessAt below, which
      // is the validated source-check timestamp. Additive, read-only, derived —
      // no ingestion semantics involved.
      wbLastUpdated: capturedState ? capturedState.maxWbLastUpdated : await getMaxWbLastUpdated(h),
      // LAST SUCCESSFUL CHECK vs LAST ACTUAL DATA WRITE.
      // `cache.lastSuccessAt` (spread in above) is the time of the latest
      // successful World Bank CHECK — it advances even when the check proved
      // every value identical and wrote nothing. `lastDataChangeAt` is the
      // moment observation VALUES were last written (MAX(observations.fetched_at)
      // via the dataset fingerprint). It deliberately does NOT move for a
      // metadata-only provenance advance: that rewrite leaves `fetched_at`
      // untouched, so this timestamp keeps meaning "the stored data changed",
      // not "anything at all was written". Null when nothing is stored yet.
      lastDataChangeAt: capturedState ? capturedState.maxFetchedAt : fingerprint?.maxFetchedAt ?? null,
      inProgress: isDatabaseRefreshInProgress() && (!getIngestProgress()?.databaseTarget || getIngestProgress().databaseTarget === target.provider),
      progress: (!getIngestProgress()?.databaseTarget || getIngestProgress().databaseTarget === target.provider) ? getIngestProgress() : null,
      // Phase 8E: persisted last completed refresh (survives remount/reload;
      // live `progress` above remains the in-memory ledger during a run).
      lastRefresh,
      // Phase 8E: terminal per-indicator outcome of the last completed run.
      refreshOutcome,
      retry: getRefreshRetryState(),
      lock,
      integrity,
      fingerprint,
      autoRefresh: {
        enabled: autoRefreshEnabled,
        ttlHours: cache.ttlHours,
      },
      // Report the target captured with this request's database handle.
      database: publicDatabaseTarget(target),
      degraded: target.isFallback || target.isDegraded,
      // Additive presentation signal (Phase 6): lets the public UI hide the
      // manual-refresh action when the backend requires an admin token.
      // Non-analytical; exposes only whether auth is required, never the token.
      refreshRequiresAuth: config.refreshAdminToken !== '',
      latestRuns,
      years: capturedYears ?? await getCachedAvailableYears(h),
      methodology: methodologyBlock(),
    });
  }));

  // ---------- integrity ----------
  app.get('/api/integrity', ah(async (req, res) => {
    const report = await runIntegrityChecks(handle());
    res.json({ ...report, methodology: methodologyBlock() });
  }));

  // ---------- manual refresh ----------
  app.post('/api/data/refresh', ah(async (req, res) => {
    const retryAfter = refreshRateLimitCheck(req);
    if (retryAfter !== null) {
      res.setHeader('Retry-After', String(retryAfter));
      throw httpError(429, 'Too many manual refresh requests. Please wait before retrying.', 'REFRESH_RATE_LIMITED');
    }
    requireRefreshAuth(req);
    const body = req.body ?? {};
    const startYear = body.startYear !== undefined ? parseYear(body.startYear, 'startYear') : undefined;
    const endYear = body.endYear !== undefined ? parseYear(body.endYear, 'endYear') : undefined;
    if (startYear !== undefined && endYear !== undefined && startYear > endYear) {
      throw httpError(400, 'Invalid range: startYear must not exceed endYear.', 'INVALID_RANGE');
    }
    let indicators;
    if (body.indicators !== undefined) {
      if (!Array.isArray(body.indicators) || body.indicators.length === 0) {
        throw httpError(400, 'Invalid indicators: expected a non-empty array of metric keys.', 'INVALID_INDICATOR');
      }
      indicators = body.indicators.map((k) => parseMetric(k));
    }
    try {
      // Phase 8F: a manual refresh while serving fallback first gives the
      // recovered primary a bounded chance to take over (revalidated before
      // promotion), so production writes land on Turso again — never silently
      // on fallback SQLite. Failure to recover simply refreshes fallback.
      if (shared?.isFallback) {
        try {
          // Fast path only: promote an equivalent-or-newer primary, but never
          // block a manual refresh on a minutes-long catch-up — the refresh
          // below simply proceeds on fallback when the primary is behind.
          await maybeRecoverPrimary(shared, {
            onWarn: (w) => console.warn(`Primary recovery: ${w.message}`),
            reconcile: false,
            ...(shared.recoveryPolicy ?? {}),
          });
        } catch {
          // Recovery is best-effort; the refresh below proceeds regardless.
        }
      }
      const summary = await refreshData({
        ...(startYear !== undefined ? { startYear } : {}),
        ...(endYear !== undefined ? { endYear } : {}),
        ...(indicators ? { indicators } : {}),
        trigger: 'manual',
        db: handle(),
        sync: shared?.refreshSync,
      });
      res.json({ ...summary, methodology: methodologyBlock() });
    } catch (error) {
      if (error.code === 'REFRESH_IN_PROGRESS') {
        throw httpError(409, 'A World Bank data refresh is already in progress.', 'REFRESH_IN_PROGRESS');
      }
      if (error.code === 'SOURCE_VINTAGE_DEFERRED') {
        throw httpError(503, 'The World Bank returned an older or missing data vintage. The refresh was deferred.', error.code);
      }
      if (error.code === 'SOURCE_ACQUISITION_DEADLINE') {
        throw httpError(503, 'The World Bank source check exceeded its acquisition window.', error.code);
      }
      throw error;
    }
  }));

  // ---------- runtime failover (Phase 8I) ----------
  // A transport-class error escaping a handler means the primary already
  // exhausted its bounded retries. With a Turso primary and enabled
  // fallback, validate-and-promote local SQLite so FUTURE requests serve
  // instead of erroring until restart. Idempotent GETs retry once on the new
  // handle (guard flag: never loops, never after headers sent). Writes and
  // refreshes are NOT retried here — their transactions already rolled back
  // and recorded failure, so the original error propagates and the NEXT
  // attempt transparently uses fallback.
  // eslint-disable-next-line no-unused-vars
  app.use(async (error, req, res, next) => {
    try {
      // Only genuine transport failures qualify; everything else (validation,
      // auth, SQL, World Bank, application bugs) fails the classifier above.
      if (res.headersSent || req._failoverRetried || !isTransportError(error)) return next(error);
      // Validate-and-promote when still on primary (no-op with an exact
      // reason unless a Turso primary + enabled fallback + usable local DB
      // all hold). Test seam: shared.failoverPolicy injects
      // mode/allowFallback/openFallback; production resolves the real config.
      const outcome = await maybeFailoverToFallback(shared, {
        onWarn: (w) => console.warn(`Runtime failover: ${w.message}`),
        cause: error,
        ...(shared?.failoverPolicy ?? {}),
      });
      if (!outcome.failedOver) {
        // Phase 8M: never fail silently — name the exact reason (throttled
        // per method+reason so an outage cannot spam the terminal).
        logFailoverNotTriggered(outcome.reason, req);
        // Already serving fallback: one bounded retry on the active handle
        // (e.g. a request that captured the handle mid-outage). Anything
        // else propagates with its reason logged above.
        if (shared?.isFallback && req.method === 'GET') {
          req._failoverRetried = true;
          return app.handle(req, res, next);
        }
        return next(error);
      }
      // Idempotent GETs retry once against the active fallback handle —
      // whether this request triggered the promotion or arrives mid-outage.
      // Writes/refreshes are never retried here: their transactions already
      // rolled back, so the original error propagates and the NEXT attempt
      // transparently uses fallback.
      if (req.method !== 'GET') return next(error);
      req._failoverRetried = true;
      return app.handle(req, res, next);
    } catch {
      return next(error);
    }
  });

  // ---------- local-only failure-injection harness (Phase 8M) ----------
  // Strictly gated: registered ONLY when ALLOW_DEV_HOOKS=1 AND the process
  // is not production. In production these routes do not exist (404).
  // Purpose: reproduce a genuine runtime Turso transport failure against the
  // LIVE active handle (no .env edits, no restart, no production outage) so
  // failover can be observed end to end, then healed. Never used by tests
  // that assert production behavior; the wrinkle it introduces (wrapped
  // methods) is fully reverted by the heal endpoint.
  const devHooksEnabled = process.env.ALLOW_DEV_HOOKS === '1' && process.env.NODE_ENV !== 'production';
  let devArmed = null;
  if (devHooksEnabled) {
    console.warn(
      'DEV HOOKS ENABLED (ALLOW_DEV_HOOKS=1, non-production): /api/dev/* failure-injection endpoints are active. Never enable in production.',
    );
    const devTransportError = () => {
      const error = new Error('SERVER_ERROR: Server returned HTTP status 503 (injected by /api/dev/db-fail-primary)');
      error.name = 'LibsqlError';
      error.code = 'SERVER_ERROR';
      return error;
    };
    // Identity-safe serving state: POLICY (DB_MODE) vs ACTIVE handle.
    app.get('/api/dev/db-state', (req, res) => {
      res.json({
        policyMode: resolveDbMode(),
        active: activeTargetOf(shared),
        label: publicDatabaseTarget(activeTargetOf(shared)).label,
        armed: !!devArmed,
      });
    });
    // Break the CURRENT active handle when it is the Turso primary: every
    // statement on it throws a transport-class error, exactly like a dead
    // Turso connection (verified shape), while the process keeps running.
    app.post('/api/dev/db-fail-primary', (req, res) => {
      const active = activeTargetOf(shared);
      if (devArmed) {
        return res.status(409).json({ error: { message: 'Failure already armed.', code: 'DEV_ALREADY_ARMED' } });
      }
      if (!shared?.current || active.provider !== 'turso' || active.isFallback || active.isDegraded) {
        return res.status(409).json({
          error: {
            message: 'Cannot arm: the active handle is not a healthy Turso primary.',
            code: 'DEV_NOT_PRIMARY',
          },
        });
      }
      const target = shared.current;
      const originals = {};
      for (const key of ['execute', 'batch', 'transaction']) {
        if (typeof target[key] === 'function') originals[key] = target[key].bind(target);
      }
      const fail = () => Promise.reject(devTransportError());
      target.execute = (...args) => fail();
      if (originals.batch) {
        target.batch = (...args) => fail();
      }
      if (originals.transaction) {
        const origTx = originals.transaction;
        target.transaction = async (...args) => {
          const tx = await origTx(...args);
          try {
            tx.execute = (...a) => fail();
            if (typeof tx.batch === 'function') tx.batch = (...a) => fail();
          } catch {
            // Best effort; the outer failure still applies.
          }
          return tx;
        };
      }
      devArmed = { target, originals };
      console.warn('DEV HOOK: primary handle armed to fail with transport errors.');
      res.json({ armed: true });
    });
    // Restore the original handle methods (healing does NOT switch handles;
    // guarded recovery promotes back on its own policy afterwards).
    app.post('/api/dev/db-heal-primary', (req, res) => {
      if (!devArmed) {
        return res.status(409).json({ error: { message: 'Nothing armed.', code: 'DEV_NOT_ARMED' } });
      }
      const { target, originals } = devArmed;
      for (const [key, fn] of Object.entries(originals)) {
        try {
          target[key] = fn;
        } catch {
          // Best effort restore.
        }
      }
      devArmed = null;
      console.warn('DEV HOOK: primary handle healed; original methods restored.');
      res.json({ healed: true });
    });
  }

  // ---------- errors ----------
  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    const status = error.httpStatus ?? 500;
    res.status(status).json({
      error: {
        message: status === 500 ? 'Internal server error.' : error.message,
        code: error.code ?? (status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR'),
      },
    });
  });

  app.use((req, res) => {
    res.status(404).json({ error: { message: `Unknown endpoint: ${req.method} ${req.path}`, code: 'NOT_FOUND' } });
  });

  return app;
}

async function boot() {
  // Production fail-closed: an unrestricted refresh endpoint or a blanket
  // CORS policy must never silently serve production traffic.
  if (process.env.NODE_ENV === 'production') {
    if (!config.refreshAdminToken) {
      console.error('Refusing to start: production requires REFRESH_ADMIN_TOKEN to be configured.');
      process.exit(1);
    }
    if (!config.corsOrigins || config.corsOrigins.length === 0) {
      console.error('Refusing to start: production requires CORS_ORIGINS to be configured.');
      process.exit(1);
    }
  }

  // Database backend selection (Phase 6A): Turso Cloud when configured,
  // otherwise the local SQLite file. A Turso outage never silently becomes
  // an uncontrolled full seed: with a usable non-empty local database and
  // ALLOW_LOCAL_DB_FALLBACK the server falls back loudly; otherwise
  // production serves degraded (empty, no auto-seed) and development fails
  // fast with the connection error.
  const target = describeDbTarget();
  if (process.env.NODE_ENV === 'production' && target.mode !== 'turso') {
    console.warn(
      'Production is serving SQLite. Verify the declared writable persistent storage; ephemeral restart survival cannot be assumed.',
    );
  }
  // Phase 8L: terminal state machine uses logical names only — never hosts,
  // URLs, tokens, or credentials. backend/.env changes require a restart:
  // configuration freezes at import and is never hot-reloaded at runtime.
  console.log(
    `Database primary: ${target.mode === 'turso' ? 'Turso (production)' : 'Local SQLite'}`,
  );

  // Phase 8G: HTTP-reachable BEFORE initialization. listen() succeeds while
  // the database/data work below still runs; /api/health answers liveness
  // immediately and every other /api route serves the explicit 503
  // DATA_SERVICE_STARTING until markServiceReady() below. Readiness is a
  // process flag, so this reordering adds zero database work.
  // Phase 8F: the shared handle cell lets a guarded primary recovery promote
  // future traffic without restarting (in-flight work keeps its reference).
  setServiceReadiness({ ready: false, state: 'starting', message: 'Data service is starting. It will be ready shortly.' });
  // Phase 8K: the shared cell carries the handle AND its target record as
  // one logical state; setActiveTarget() transitions them together.
  const shared = {
    current: null,
    provider: target.mode === 'turso' ? 'turso' : 'sqlite',
    isFallback: false,
    isDegraded: false,
    isProduction: process.env.NODE_ENV === 'production',
  };
  shared.refreshSync = createRefreshTargets(shared);
  if (shared.refreshSync.targets.sqlite?.reason === 'SQLITE_PERSISTENCE_UNVERIFIED') {
    console.warn('SQLite synchronization and fallback require a declared persistent writable database directory or an explicitly enabled temporary SQLite peer.');
  }
  const app = createApp({ shared });
  const server = app.listen(config.port, () => {
    console.log(`World Bank India GDP ranking backend listening on port ${config.port}`);
    console.log(`  Health: http://localhost:${config.port}/api/health`);
  });

  let db = null;
  let degraded = false;
  let isFallback = false;
  const isProduction = process.env.NODE_ENV === 'production';
  // Phase 7B: derived dataset metadata (1 row) once the handle exists, so
  // boot decisions below never scan the observations table on a warm
  // database. Null = unknown (legacy database): legacy scans apply once,
  // then the row is bootstrapped below and never rescanned per restart.
  let datasetState = null;
  // Update 012 (F01): the whole pre-readiness Turso sequence runs under one
  // overall deadline enforced at the fetch layer (db/index.js). A hung remote
  // now fails into the degraded branch within DB_INIT_TIMEOUT_MS instead of
  // wedging readiness forever; local SQLite ignores the deadline by design.
  const bootInitStartedAt = Date.now();
  setRemoteRequestDeadline(config.dbInitTimeoutMs);
  try {
    db = getDb();
    await initDatabase(db, { localFile: target.mode === 'local' });
    await pingDatabase(db);
    datasetState = await getDatasetState(db);
    if (target.mode === 'turso') {
      const present = datasetState ? datasetState.observationCount : await countObservations(db);
      console.log(
        present > 0
          ? `Turso database reachable with ${present} stored observations; no startup ingestion needed.`
          : 'Turso database reachable but empty; startup ingestion will seed it.',
      );
    }
    // Phase 8F/8K: record the ACTUAL active handle for the public Status UI
    // through the single authoritative transition (cell + mirror together).
    setActiveTarget(shared, {
      handle: db,
      provider: target.mode === 'turso' ? 'turso' : 'sqlite',
      isFallback: false,
      isDegraded: false,
    });
  } catch (error) {
    const fallback = config.allowLocalDbFallback ? await openExistingLocalDb() : null;
    if (fallback) {
      console.warn(
        `Primary database (${target.mode}) unreachable (${error.message}); serving from the existing local database instead. Investigate the primary database outage promptly.`,
      );
      db = fallback.handle;
      isFallback = true;
      setActiveTarget(shared, { handle: db, provider: 'sqlite', isFallback: true, isDegraded: false });
    } else if (process.env.NODE_ENV === 'production') {
      console.error(
        `Primary database (${target.mode}) unreachable and no usable local database exists (${error.message}). Serving DEGRADED with an empty dataset and no automatic seeding; POST /api/data/refresh once the database recovers.`,
      );
      degraded = true;
      db = getDb();
      try {
        await initDatabase(db, { localFile: target.mode === 'local' });
      } catch {
        // Degraded means best-effort; request paths already tolerate an empty store.
      }
      setActiveTarget(shared, {
        handle: db,
        provider: target.mode === 'turso' ? 'turso' : 'sqlite',
        isFallback: false,
        isDegraded: true,
      });
    } else {
      // Phase 8G: the HTTP server above already listens. Record the failed
      // state (in case anything observes before exit), close the listener,
      // then fail exactly as before (development fast-fail on init errors).
      clearRemoteRequestDeadline();
      setServiceReadiness({ ready: false, state: 'failed', message: `Data service failed to start: ${error.message}` });
      try {
        await new Promise((resolve) => server.close(resolve));
      } catch {
        // Best effort; the process exits below regardless.
      }
      throw error;
    }
  }
  // The active handle + target record were published together by
  // setActiveTarget() in the branch above (single transition, no split
  // state). Requests served before boot selection received 503
  // DATA_SERVICE_STARTING; in-flight ones keep going.
  // A fallback handle may carry its own derived row; re-read so the boot
  // decisions below use it instead of scanning.
  if (!datasetState && db && !degraded) {
    try {
      datasetState = await getDatasetState(db);
    } catch {
      datasetState = null;
    }
  }

  // Crash recovery first: a stale SQLite lock must never wedge the server.
  try {
    const state = await getRefreshLockState(db);
    if (state?.locked) {
      const recovered = await recoverAbandonedRefreshLock(db, { local: shared.provider === 'sqlite', reason: 'server boot recovery' });
      if (!recovered.skipped) {
        console.log('Recovered an abandoned refresh lock.');
      } else {
        // Update 012 (F05): an unexpired lease from an interrupted refresh is
        // respected (never cleared early), but say so with its age so the
        // resulting ≤lease freshness delay is diagnosable. Serving is
        // unaffected; the maintenance/boot stale checks retry after expiry.
        const updatedMs = Date.parse(state.updatedAt ?? '');
        const ageMs = Number.isFinite(updatedMs) ? Math.max(0, Date.now() - updatedMs) : null;
        const remainingMs = ageMs === null ? null : Math.max(0, REFRESH_LOCK_LEASE_MS - ageMs);
        console.warn(
          `Refresh lock held by an earlier run (age ${ageMs === null ? 'unknown' : `${Math.round(ageMs / 1000)}s`}` +
          `${remainingMs === null ? '' : `, lease expires in ${Math.round(remainingMs / 1000)}s`}); ` +
          'serving the committed dataset; refresh deferred until the lease expires.',
        );
      }
    }
  } catch (error) {
    console.warn(`Refresh-lock recovery skipped: ${error.message}`);
  }
  clearRemoteRequestDeadline();

  // Initialization complete: further /api traffic serves normally. Seeding of
  // an empty database and stale-cache refresh below stay background work —
  // /api/years reports DATA_LOADING (503) while the first seed runs.
  markServiceReady(degraded ? 'degraded' : 'ready');
  console.log(
    degraded
      ? `Database status: degraded (empty dataset, automatic recovery probing active; initialization ${Date.now() - bootInitStartedAt}ms)`
      : `Database status: ready (initialization ${Date.now() - bootInitStartedAt}ms)`,
  );

  // First-run behavior: ingest on empty when enabled — now in the
  // background, after listen(), so startup never blocks availability.
  // Degraded production never seeds: a giant unattended ingest is exactly
  // the failure mode persistence exists to avoid.
  // Phase 7B: emptiness comes from dataset_state when derived (no scan);
  // a populated database without a row gets its one-time bootstrap here
  // (exact scans, once per database — never per restart).
  try {
    if (degraded) {
      console.log('Degraded mode: automatic startup ingestion is disabled until the primary database recovers.');
    } else if ((datasetState ? datasetState.observationCount : await countObservations(db)) === 0) {
      if (config.autoIngestOnEmpty) {
        console.log('Database is empty; ingesting World Bank data in the background...');
        ensureDataPresent(db, { trigger: 'boot', sync: shared.refreshSync }).then(
          () => console.log('Startup ingestion complete.'),
          (error) => console.error(`Startup ingestion failed: ${error.message}`),
        );
      } else {
        console.log('Database is empty; WB_AUTO_INGEST_ON_EMPTY=0 so startup ingestion is skipped. POST /api/data/refresh to ingest.');
      }
    } else {
      if (!datasetState) {
        // One-time bootstrap for a legacy populated database: derive the
        // exact metadata once so every later restart serves it from 1 row.
        // INSERT-only (never overwrite): a concurrent successful publish
        // always wins over this stale-capable bootstrap.
        try {
          const computed = await computeDatasetState(db);
          const inserted = await insertDatasetStateIfAbsent(db, {
            ...computed,
            contentVersion: 1,
            integrityVerifiedContentVersion: null,
            updatedRunId: null,
          });
          datasetState = await getDatasetState(db);
          if (inserted) {
            console.log(
              `Dataset metadata bootstrapped (content v1, ${datasetState?.observationCount ?? 0} observations).`,
            );
          }
        } catch (error) {
          console.warn(`Dataset metadata bootstrap skipped: ${error.message}`);
        }
      }
      const cache = await getCacheStatus(db);
      // Update 012 (F06): the boot check now decides only for the SERVING
      // store. A fresh serving Turso must not pay for peer discovery at boot
      // (peer open + possible ephemeral-peer rebuild acquisition competing
      // with first reads on a constrained instance); the 60 s maintenance
      // tick runs the same checkReplica decision moments later, post-ready.
      if (cache.refreshDue) {
        // Stale cache at boot: refresh in the background while serving.
        // maybeAutoRefresh() re-checks all guards (freshness, locks,
        // post-failure cooldown), so this is safe to attempt unconditionally.
        const decision = await maybeAutoRefresh(db, {
          sync: shared.refreshSync,
          checkReplica: true,
          recoverExpired: true, localTarget: shared.provider === 'sqlite',
          onWarn: (w) => console.warn(`Auto-refresh: ${w.message}`),
          // Phase 8K: same background-death failover as the TTL middleware.
          onTransportFailure: (failure) => {
            maybeFailoverToFallback(shared, {
              onWarn: (w) => console.warn(`Runtime failover: ${w.message}`),
              cause: failure,
            }).catch(() => {});
          },
        });
        if (decision.triggered && cache.refreshDue) {
          console.log(`Cache is stale (last success: ${cache.lastSuccessAt ?? 'never'}); automatic refresh started in the background.`);
        } else if (cache.refreshDue) {
          console.log(`Cache is stale (last success: ${cache.lastSuccessAt ?? 'never'}); automatic refresh not started (${decision.reason}). POST /api/data/refresh to refresh manually.`);
        }
      }
    }
  } catch (error) {
    console.error(`Startup data check failed: ${error.message}`);
  }

  // The server clock owns TTL checks even when every local UI request uses
  // signed, passive ingress. Start it before optional integrity reporting.
  const stopMaintenance = config.autoRefreshOnStale ? startMaintenance(async () => {
    if (!getServiceReadiness().ready) return;
    if (shared.isDegraded) {
      // Update 012 (F03): bounded re-probe out of degraded mode (single-flight
      // + cooldown inside maybeRecoverDegraded). On recovery, fall through so
      // this same tick applies the normal freshness decision to the healed
      // handle; while still degraded, nothing else runs this tick.
      const recovered = await maybeRecoverDegraded(shared, {
        onWarn: (w) => console.warn(`Degraded recovery: ${w.message}`),
      });
      if (!recovered?.recovered) return;
    }
    if (shared.isFallback) await maybeRecoverPrimary(shared, {
      reconcile: !shared.refreshSync.pending, onWarn: w => console.warn(`Primary recovery: ${w.message}`),
    });
    await maybeAutoRefresh(shared.current ?? db, { onWarn: w => console.warn(`Auto-refresh: ${w.message}`),
      sync: shared.refreshSync, checkReplica: true, recoverExpired: true, localTarget: shared.provider === 'sqlite',
      onTransportFailure: cause => maybeFailoverToFallback(shared, { cause }).catch(() => {}) });
    if (!isRefreshInProgress()) await persistVerifiedGeneration(shared.current ?? db);
  }, { onError: () => console.warn('Scheduled maintenance unavailable; serving the last valid dataset.') }) : () => {};
  server.once('close', () => { stopMaintenance(); shared.refreshSync.close().catch(() => {}); });

  // Integrity report at boot (warn-only; the API exposes the full report).
  // Phase 7B: the cheap + run/metadata battery only (small tables, short
  // index probes) — the observation-table scans run on demand through
  // /api/data-status (first request per content generation) and explicit
  // /api/integrity, never on every restart. The verification state of the
  // current content generation is logged from dataset_state instead.
  try {
    const cheap = await runCheapIntegrityChecks(db);
    const meta = await runMetadataIntegrityChecks(db);
    const checks = mergeIntegrityChecks(cheap, meta);
    const failed = checks.filter((c) => c.status === 'fail');
    if (failed.length > 0) {
      console.warn(`Integrity: ${failed.length} check(s) failing: ${failed.map((c) => c.check).join(', ')}`);
    } else {
      console.log('Integrity checks passed.');
    }
    if (datasetState) {
      const verified = datasetState.integrityVerifiedContentVersion;
      console.log(
        verified != null && verified === datasetState.contentVersion
          ? `Content v${datasetState.contentVersion} integrity-verified.`
          : `Content v${datasetState.contentVersion} not yet integrity-verified; first status request verifies it.`,
      );
    }
  } catch (error) {
    console.warn(`Integrity checks skipped: ${error.message}`);
  }

  const shutdown = () => {
    stopMaintenance();
    console.log('Shutting down...');
    server.close(() => {
      closeDb();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  boot().catch((error) => {
    console.error(`Server failed to start: ${error.message}`);
    process.exitCode = 1;
  });
}

export default createApp;
