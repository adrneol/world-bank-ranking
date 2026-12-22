/** Production storage policy and lifecycle, using two disposable libSQL files
 * and the local World Bank stub. The remote provider is represented by a file
 * URL or an unreachable loopback address; no hosted database is contacted. */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { setTimeout as delay } from 'node:timers/promises';
import { startStubWorldBank } from './helpers/stubWorldBank.js';

const cwd = new URL('../', import.meta.url);
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wdi-ephemeral-'));
const primaryFile = path.join(directory, 'primary.db');
const localFile = path.join(directory, 'temporary', 'peer.db');
const env = {
  ...process.env, NODE_ENV: 'production', NODE_TEST_CONTEXT: 'child-v8',
  DB_MODE: 'turso', TURSO_DATABASE_URL: pathToFileURL(primaryFile).href, TURSO_AUTH_TOKEN: '',
  DATABASE_FILE: localFile, SQLITE_PERSISTENT_DIRECTORY: '', ALLOW_LOCAL_DB_FALLBACK: 'true',
  ALLOW_EPHEMERAL_SQLITE_FALLBACK: 'true', REFRESH_ADMIN_TOKEN: 'fixture-admin',
  CORS_ORIGINS: 'http://localhost', API_PROXY_SECRET: '', WB_AUTO_INGEST_ON_EMPTY: '1',
  WB_AUTO_REFRESH_ON_STALE: '1', CACHE_TTL_HOURS: '24', INGEST_START_YEAR: '2024',
  INGEST_END_YEAR: '2025', WB_MAX_RETRIES: '0', WB_RETRY_BASE_MS: '10',
  WB_FAILOVER_COOLDOWN_MS: '0', WB_RECOVERY_CONFIRM_MS: '0',
  WORLD_BANK_API_BASE_URL: 'http://127.0.0.1:9/v2', GEO_PROVIDER_URL: 'http://127.0.0.1:9/{ip}',
};

const run = (source, overrides = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', source], {
  cwd, encoding: 'utf8', env: { ...env, ...overrides }, timeout: 20000,
});

test('production eligibility matrix preserves defaults, declared disks and development behavior', () => {
  const policy = `import assert from 'node:assert/strict';
    import config from './src/config.js';
    import { createSynchronizationLocalHandle, openExistingLocalDb, persistentLocalStorageAvailable } from './src/db/index.js';
    import { createRefreshTargets } from './src/services/refreshTargets.js';
    import { maybeFailoverToFallback } from './src/server.js';
    const shared={current:null,provider:'turso',isProduction:process.env.NODE_ENV==='production'};
    const sync=createRefreshTargets(shared);
    let opened=false;
    try { const handle=await createSynchronizationLocalHandle(); opened=true; handle.close(); }
    catch(error) { assert.equal(error.code,'SQLITE_PERSISTENCE_UNVERIFIED'); }
    assert.equal(await openExistingLocalDb(),null,'an empty peer never serves');
    const outcome=await maybeFailoverToFallback(shared);
    console.log(JSON.stringify({ flag:config.allowEphemeralSqliteFallback, configured:sync.configured.has('sqlite'), opened,
      persistent:persistentLocalStorageAvailable(), reason:outcome.reason }));
    await sync.close();`;
  const disk = path.join(directory, 'disk');
  fs.mkdirSync(disk);
  const cases = [
    ['absent', { ALLOW_EPHEMERAL_SQLITE_FALLBACK: undefined }, false, false, false, false],
    ['false', { ALLOW_EPHEMERAL_SQLITE_FALLBACK: 'false' }, false, false, false, false],
    ['Turso only', { ALLOW_EPHEMERAL_SQLITE_FALLBACK: '0', ALLOW_LOCAL_DB_FALLBACK: 'false' }, false, false, false, false],
    ['temporary', {}, true, true, true, false],
    ['maintenance only', { ALLOW_EPHEMERAL_SQLITE_FALLBACK: '1', ALLOW_LOCAL_DB_FALLBACK: 'false' }, true, true, true, false],
    ['paid disk', { ALLOW_EPHEMERAL_SQLITE_FALLBACK: 'false', SQLITE_PERSISTENT_DIRECTORY: disk }, false, true, true, true],
    ['paid disk with opt-in', { SQLITE_PERSISTENT_DIRECTORY: disk }, true, true, true, true],
    ['invalid absolute declaration', { SQLITE_PERSISTENT_DIRECTORY: path.join(directory, 'missing-mount') }, true, true, false, false],
    ['invalid relative declaration', { SQLITE_PERSISTENT_DIRECTORY: 'relative-mount' }, true, false, false, false],
    ['outside declared directory', { SQLITE_PERSISTENT_DIRECTORY: disk, DATABASE_FILE: path.join(directory, 'outside.db') }, true, true, false, false],
    ['hosted local mode', { DB_MODE: 'local' }, true, true, false, false],
    ['development', { NODE_ENV: 'development', DB_MODE: 'local', ALLOW_EPHEMERAL_SQLITE_FALLBACK: 'false' }, false, true, true, false],
  ];
  for (const [name, overrides, flag, configured, opened, persistent] of cases) {
    const file = path.join(overrides.SQLITE_PERSISTENT_DIRECTORY === disk ? disk : directory, name + '.db');
    const result = run(policy, { DATABASE_FILE: file, ...overrides });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    const report = JSON.parse(result.stdout.trim().split('\n').at(-1));
    assert.deepEqual(report, { flag, configured, opened, persistent,
      reason: overrides.DB_MODE === 'local' ? 'primary-not-turso' : overrides.ALLOW_LOCAL_DB_FALLBACK === 'false' ? 'fallback-disabled' : 'no-valid-fallback' }, name);
    assert.equal(fs.existsSync(overrides.DATABASE_FILE ?? file), opened, name);
  }
  const boolean = run(`import config from './src/config.js'; console.log(config.allowEphemeralSqliteFallback);`, { ALLOW_EPHEMERAL_SQLITE_FALLBACK: 'invalid' });
  assert.notEqual(boolean.status, 0);
  assert.match(boolean.stderr, /ALLOW_EPHEMERAL_SQLITE_FALLBACK must be a boolean/);
});

async function waitFor(check, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(1000);
  }
  assert.fail('fixture condition did not become true');
}

async function startBackend(overrides = {}) {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, ['src/server.js'], { cwd, env: { ...env, PORT: String(port), ...overrides } });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
  };
  try {
    await waitFor(async () => {
      assert.equal(child.exitCode, null, logs);
      try { return (await (await fetch(base + '/api/health')).json()).ready; } catch { return false; }
    });
    return { base, stop, logs: () => logs };
  } catch (error) { await stop(); throw error; }
}

test('cold boot, temporary peer reconstruction, failover, recovery and filesystem loss', async () => {
  let adjustment = 0;
  const stub = await startStubWorldBank({ seriesRowsFor: (key, rows) => adjustment && key === 'nominal_current'
    ? rows.map(row => row.countryiso3code === 'IND' && Number(row.date) === 2025 && row.value != null ? { ...row, value: Number(row.value) + adjustment } : row)
    : rows });
  env.WORLD_BANK_API_BASE_URL = stub.baseUrl;
  Object.assign(process.env, env);
  const { getDb, closeDb, initDatabase, openExistingLocalDb, persistentLocalStorageAvailable } = await import('../src/db/index.js');
  const { createRefreshTargets } = await import('../src/services/refreshTargets.js');
  const { getCacheStatus, refreshData, maybeAutoRefresh } = await import('../src/wb/ingest.js');
  const { compareDatasetContent, getDatasetState, refreshLockStatus } = await import('../src/db/repository.js');
  const { maybeFailoverToFallback, maybeRecoverPrimary } = await import('../src/server.js');
  let backend, sync, fallback, recovered;
  try {
    let primary = getDb();
    await initDatabase(primary);
    const seed = await refreshData({ db: primary });
    assert.equal(seed.status, 'success');
    const requests = stub.requestCount();
    const initial = await getDatasetState(primary);
    assert.equal((await getCacheStatus(primary)).fresh, true);
    assert.equal(fs.existsSync(localFile), false);
    assert.equal(await openExistingLocalDb(), null);
    const shared = { current: primary, provider: 'turso', isProduction: true };
    assert.equal((await maybeFailoverToFallback(shared)).reason, 'no-valid-fallback');
    closeDb();
    stub.reset();
    backend = await startBackend();
    // Update 012 (F06): peer discovery/rebuild is deferred from the boot path
    // to the first 60 s maintenance tick, so allow tick + acquisition time.
    await waitFor(async () => {
      const opened = await openExistingLocalDb();
      if (!opened) return false;
      try { return (await getCacheStatus(opened.handle)).fresh && !(await refreshLockStatus(opened.handle)).locked; }
      finally { opened.handle.close(); }
    }, 180000);
    await waitFor(async () => {
      const response = await fetch(backend.base + '/api/data-status?readOnly=1');
      if (!response.ok) return false;
      const status = await response.json();
      return !status.inProgress && !status.lock?.locked;
    });
    assert.equal(stub.requestCount(), 0, 'validated primary rebuilds peer without source acquisition');
    const years = await fetch(backend.base + '/api/years?readOnly=1');
    assert.equal(years.status, 200);
    await backend.stop(); backend = null;
    primary = getDb(); shared.current = primary;
    assert.equal((await getDatasetState(primary)).contentVersion, initial.contentVersion);
    assert.equal((await getDatasetState(primary)).maxFetchedAt, initial.maxFetchedAt);
    fallback = (await openExistingLocalDb()).handle;
    assert.equal((await compareDatasetContent(primary, fallback, { compareVintages: true })).identical, true);
    assert.equal(persistentLocalStorageAvailable(), false);
    const report = spawnSync(process.execPath, ['src/scripts/verifyDatabases.js', '--compare'], { cwd, env, encoding: 'utf8' });
    assert.equal(report.status, 0, report.stderr);
    assert.equal(JSON.parse(report.stdout).persistentSqliteLocationVerified, false);
    fallback.close(); fallback = null;

    sync = createRefreshTargets(shared); shared.refreshSync = sync;
    stub.reset();
    assert.equal((await maybeAutoRefresh(primary, { sync, checkReplica: true })).triggered, false);
    assert.equal(stub.requestCount(), 0, 'fresh synchronized peers cause no source requests');
    assert.equal((await maybeFailoverToFallback(shared)).failedOver, true);
    fallback = shared.current;
    const unchanged = await refreshData({ db: fallback, sync });
    assert.equal(unchanged.rowsUpserted, 0);
    assert.equal(sync.targets.turso.rowsUpserted, 0);
    assert.equal(stub.requestCount(), requests);
    adjustment = 17; stub.reset(); stub.setSeriesLastUpdated('2027-01-01');
    const publishing = refreshData({ db: fallback, sync });
    await assert.rejects(refreshData({ db: fallback, sync }), { code: 'REFRESH_IN_PROGRESS' });
    const synchronized = await publishing;
    assert.equal(synchronized.rowsUpserted, 1);
    assert.equal(sync.targets.turso.rowsUpserted, 1);
    assert.equal(stub.requestCount(), requests);
    assert.equal((await compareDatasetContent(primary, fallback, { compareVintages: true })).identical, true);
    const beforePartial = await getDatasetState(fallback);
    const primaryBeforePartial = await getDatasetState(primary);
    adjustment = 42; stub.reset(); stub.setSeriesLastUpdated('2027-01-02');
    stub.failNextMatching({ substring: '/country/all/indicator/NY.GDP.MKTP.CD', times: 100 });
    const partial = await refreshData({ db: fallback, sync });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.rowsUpserted, 0);
    assert.deepEqual(await getDatasetState(fallback), beforePartial);
    assert.deepEqual(await getDatasetState(primary), primaryBeforePartial);
    stub.reset(); stub.setSeriesLastUpdated('2027-01-02');
    const revision = await refreshData({ db: fallback });
    assert.equal(revision.rowsUpserted, 1);
    assert.equal((await maybeRecoverPrimary(shared)).recovered, true, 'real recovery probe reconciles revised fallback');
    recovered = shared.current;
    assert.equal((await compareDatasetContent(recovered, fallback, { compareVintages: true })).identical, true);
    assert.equal(shared.provider, 'turso');
    assert.equal(persistentLocalStorageAvailable(), false);
    const paidFile = path.join(directory, 'disk', 'validated.db');
    fs.mkdirSync(path.dirname(paidFile), { recursive: true });
    await fallback.execute({ sql: 'VACUUM INTO ?', args: [paidFile] });
    await sync.close(); sync = null;
    fallback.close(); fallback = null;
    recovered.close(); recovered = null;
    closeDb();

    // Boot during a primary outage from a valid peer, then lose the whole peer.
    backend = await startBackend({ TURSO_DATABASE_URL: 'http://127.0.0.1:9' });
    const status = await (await fetch(backend.base + '/api/data-status?readOnly=1')).json();
    assert.equal(status.database.fallback, true);
    await backend.stop(); backend = null;
    backend = await startBackend({ TURSO_DATABASE_URL: 'http://127.0.0.1:9', ALLOW_LOCAL_DB_FALLBACK: 'false' });
    assert.equal((await (await fetch(backend.base + '/api/health')).json()).state, 'degraded');
    await backend.stop(); backend = null;
    backend = await startBackend({ TURSO_DATABASE_URL: 'http://127.0.0.1:9', DATABASE_FILE: paidFile,
      SQLITE_PERSISTENT_DIRECTORY: path.dirname(paidFile), ALLOW_EPHEMERAL_SQLITE_FALLBACK: 'false' });
    assert.equal((await (await fetch(backend.base + '/api/data-status?readOnly=1')).json()).database.fallback, true);
    await backend.stop(); backend = null;
    // A new empty filesystem root models a Render reset without depending on
    // Windows releasing every native connection to the previous fixture file.
    const resetFile = path.join(directory, 'reset-filesystem', 'peer.db');
    assert.equal(fs.existsSync(resetFile), false);
    backend = await startBackend({ TURSO_DATABASE_URL: 'http://127.0.0.1:9', DATABASE_FILE: resetFile });
    assert.equal((await (await fetch(backend.base + '/api/health')).json()).state, 'degraded');
    assert.equal(fs.existsSync(resetFile), false);
    assert.equal((await fetch(backend.base + '/api/years?readOnly=1')).ok, false);
    await backend.stop(); backend = null;

    // Use a separate corrupt file: Windows can retain a native handle after
    // opening a malformed SQLite header until the process exits.
    const corruptFile = path.join(directory, 'corrupt.db');
    fs.writeFileSync(corruptFile, 'not a database');
    const rejected = run(`import assert from 'node:assert/strict';
      import { openExistingLocalDb } from './src/db/index.js';
      import { maybeFailoverToFallback } from './src/server.js';
      assert.equal(await openExistingLocalDb(), null);
      assert.equal((await maybeFailoverToFallback({provider:'turso'})).reason,'no-valid-fallback');`,
    { DATABASE_FILE: corruptFile });
    assert.equal(rejected.status, 0, rejected.stderr);
    stub.reset(); stub.setSeriesLastUpdated('2027-01-02');
    backend = await startBackend({ DATABASE_FILE: resetFile });
    await waitFor(async () => {
      const response = await fetch(backend.base + '/api/data-status?readOnly=1');
      if (!response.ok) return false;
      const status = await response.json();
      if (!fs.existsSync(resetFile) || status.inProgress || status.lock?.locked) return false;
      const handle = createClient({url:pathToFileURL(resetFile).href});
      try { return (await getCacheStatus(handle)).fresh; } catch { return false; } finally { handle.close(); }
    }, 180000);
    await backend.stop(); backend = null;
    const rebuilt = spawnSync(process.execPath, ['src/scripts/verifyDatabases.js', '--compare'], {
      cwd, env: { ...env, DATABASE_FILE: resetFile }, encoding: 'utf8',
    });
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    const rebuiltReport = JSON.parse(rebuilt.stdout);
    assert.equal(rebuiltReport.stores.sqlite.fresh, true);
    assert.equal(rebuiltReport.comparison.identical, true);
    assert.equal(rebuiltReport.persistentSqliteLocationVerified, false);
    assert.equal(stub.requestCount(), 0);
    console.log(JSON.stringify({ scenario: 'cold peer rebuild', sourceRequests: 0, primaryEconomicUpserts: 0,
      peerInitialObservations: initial.observationCount, unchangedEconomicUpserts: unchanged.rowsUpserted, revisedEconomicUpserts: revision.rowsUpserted }));
  } catch (error) {
    if (backend) console.error(backend.logs());
    throw error;
  } finally {
    await backend?.stop();
    await sync?.close();
    fallback?.close(); recovered?.close(); closeDb();
    await stub.close();
  }
});

test.after(() => {
  // Native SQLite handles may release their files asynchronously on Windows.
  try { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* OS temp cleanup */ }
});
