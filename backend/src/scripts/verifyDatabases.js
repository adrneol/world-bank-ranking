/** Administrative read-only verification; never initializes or refreshes a store. */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import config from '../config.js';
import { createConfiguredTursoHandle, persistentLocalStorageAvailable, resolveDbMode } from '../db/index.js';
import { compareDatasetContent, getDatasetState, refreshRunOutcome, refreshLockStatus, parseProgressSummary, getLatestFetchRun, paginationProof } from '../db/repository.js';
import { getCacheStatus } from '../wb/ingest.js';

const compare = process.argv.includes('--compare');
const handles = {};
const states = {};
const report = { configuredServingMode: resolveDbMode(), persistentSqliteLocationVerified: persistentLocalStorageAvailable(), stores: {} };
async function bounded(work, ms) {
  let timer;
  try {
    return await Promise.race([work(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('Read verification timed out.'), { code: 'VERIFY_TIMEOUT' })), ms);
    })]);
  } finally { clearTimeout(timer); }
}

for (const provider of ['sqlite', 'turso']) {
  const configured = provider === 'sqlite' || Boolean(config.tursoDatabaseUrl);
  if (!configured) { report.stores[provider] = { configured: false }; continue; }
  try {
    if (provider === 'sqlite' && !fs.existsSync(config.databaseFile)) {
      report.stores.sqlite = { configured: true, available: false, reason: 'No existing SQLite file' };
      continue;
    }
    const db = provider === 'sqlite' ? createClient({ url: pathToFileURL(config.databaseFile).href }) : createConfiguredTursoHandle();
    handles[provider] = db;
    const { cache, state, lock, evidence } = await bounded(async () => ({ cache: await getCacheStatus(db), state: await getDatasetState(db), lock: await refreshLockStatus(db), evidence: paginationProof(await getLatestFetchRun(db)) }), 20_000);
    states[provider] = state;
    report.stores[provider] = { configured: true, available: true, observations: cache.observations,
      vintage: cache.wbLastUpdated, lastSuccessAt: cache.lastSuccessAt, fresh: cache.fresh, ttlHours: cache.ttlHours,
      paginationVerified: cache.paginationVerified, sourceCheckId: cache.sourceCheckId,
      acquisition: evidence ? { kind: evidence.kind, sourceRequests: evidence.kind === 'legacy' ? evidence.sourceRequests : evidence.requests, origin: evidence.origin ?? null } : null,
      generation: state?.contentVersion ?? null, lastEconomicWriteAt: state?.maxFetchedAt ?? null,
      refreshLock: { locked: Boolean(lock?.locked), runId: lock?.runId ?? null },
      latestRun: cache.lastRun ? { id: cache.lastRun.id, trigger: cache.lastRun.trigger, outcome: refreshRunOutcome(cache.lastRun),
        completedAt: cache.lastRun.completed_at, requests: cache.lastRun.requests, pagesFetched: cache.lastRun.pages_fetched,
        sourceRequests: parseProgressSummary(cache.lastRun.progress_summary)?.timing?.sourceRequests ?? null } : null };
  } catch (error) {
    report.stores[provider] = { configured: true, available: false, reason: error.code ?? error.name };
  }
}

try {
  if (compare) {
    if (!report.stores.sqlite?.available || !report.stores.turso?.available) {
      report.comparison = { verified: false, reason: 'Both configured stores must be readable' };
    } else {
      const { equivalence, after, afterCache } = await bounded(async () => ({
        equivalence: await compareDatasetContent(handles.sqlite, handles.turso, { compareVintages: true }),
        after: await Promise.all([getDatasetState(handles.sqlite), getDatasetState(handles.turso)]),
        afterCache: await Promise.all([getCacheStatus(handles.sqlite), getCacheStatus(handles.turso)]),
      }), 300_000);
      const stable = ['sqlite', 'turso'].every((provider, i) => states[provider] && after[i] &&
        states[provider].contentVersion === after[i].contentVersion && states[provider].updatedRunId === after[i].updatedRunId);
      const freshnessStable = ['sqlite','turso'].every((provider, i) =>
        report.stores[provider].lastSuccessAt === afterCache[i].lastSuccessAt &&
        report.stores[provider].sourceCheckId === afterCache[i].sourceCheckId);
      report.comparison = { ...equivalence, verified: stable, freshnessStable };
      if (!stable) report.comparison.reason = 'Published state changed or could not be established during comparison';
    }
  }
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(report.stores).some(store => store.configured && !store.available)) process.exitCode = 1;
  else if (compare && (!report.comparison?.verified || !report.comparison?.identical)) process.exitCode = 2;
} catch (error) {
  console.error(JSON.stringify({ verificationFailed: true, reason: error.code ?? error.name }));
  process.exitCode = 1;
} finally {
  for (const db of Object.values(handles)) db.close();
}
