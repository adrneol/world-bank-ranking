/** Update 012 (F03/F05) — degraded re-probe and lock lease diagnostics.
 *
 * F03: a degraded boot recovers in-process when the primary probe becomes
 * healthy (single-flight + cooldown), without a restart. The candidate is a
 * real disposable libSQL file initialized through the same initDatabase path
 * production probing uses; configuredMode/createProbe are the documented
 * test seams (production always resolves the real Turso configuration).
 * F05: /api/data-status exposes additive lock age/lease fields while serving
 * is never lock-gated.
 *
 * The stub base URL is set before the first src import (config freezes at
 * import), so the lock test runs first and imports src only afterwards.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startStubWorldBank, useStubBaseUrl } from './helpers/stubWorldBank.js';

function fileUrl(p) {
  return 'file:' + p.replace(/\\/g, '/');
}

test('data-status exposes lock age and lease fields without gating reads (F05)', async () => {
  const stub = await startStubWorldBank();
  useStubBaseUrl(stub.baseUrl);
  let db;
  let server;
  try {
    const { createMemoryTestDb } = await import('./helpers/testDb.js');
    ({ db } = await createMemoryTestDb());
    const repository = await import('../src/db/repository.js');
    const { refreshData, REFRESH_LOCK_LEASE_MS } = await import('../src/wb/ingest.js');
    const { createApp } = await import('../src/server.js');
    await refreshData({ db, startYear: 2024, endYear: 2025, trigger: 'test-seed' });
    assert.equal(await repository.acquireRefreshLock(db, { runId: 999, holder: 'test:pid-1' }), true);
    const aged = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    await db.execute({ sql: 'UPDATE refresh_locks SET updated_at = ? WHERE id = 1', args: [aged] });

    const app = createApp({ db, autoRefresh: false });
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(base + '/api/data-status?readOnly=1');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.lock.locked, true);
    assert.ok(body.lock.ageMs >= 5 * 60 * 1000 - 5000, `ageMs=${body.lock.ageMs}`);
    assert.ok(body.lock.leaseRemainingMs > 0 && body.lock.leaseRemainingMs <= REFRESH_LOCK_LEASE_MS);
    assert.equal(body.lock.leaseExpired, false);
    assert.ok(Date.parse(body.lock.leaseExpiresAt) > Date.now());
    // Serving is not lock-gated: years answers while the lock is held.
    const years = await fetch(base + '/api/years?readOnly=1');
    assert.equal(years.status, 200);
    await repository.releaseRefreshLock(db);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    db?.close();
    await stub.close();
  }
});

test('degraded state recovers via bounded probe, then cooldown gates repeats (F03)', async () => {
  const { createClient } = await import('@libsql/client');
  const { initDatabase, closeDb } = await import('../src/db/index.js');
  const {
    maybeRecoverDegraded, resetDegradedRecoveryState, setActiveTarget,
    getServiceReadiness, setServiceReadiness,
  } = await import('../src/server.js');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdi-degraded-'));
  const candidate = createClient({ url: fileUrl(path.join(dir, 'candidate.db')) });
  try {
    await initDatabase(candidate, { localFile: true });
    const shared = {
      current: candidate, provider: 'turso', isFallback: false, isDegraded: true, isProduction: true,
    };
    setActiveTarget(shared, { handle: candidate, provider: 'turso', isFallback: false, isDegraded: true });
    setServiceReadiness({ ready: true, state: 'degraded', message: 'degraded' });
    resetDegradedRecoveryState();

    const first = await maybeRecoverDegraded(shared, {
      configuredMode: 'turso',
      createProbe: () => candidate,
    });
    assert.equal(first.recovered, true);
    assert.equal(shared.isDegraded, false);
    assert.equal(shared.current, candidate, 'validated candidate promoted as the active handle');
    assert.equal(getServiceReadiness().state, 'ready');

    // Cooldown: a fresh degraded episode must not re-probe immediately.
    shared.isDegraded = true;
    const second = await maybeRecoverDegraded(shared, {
      configuredMode: 'turso',
      createProbe: () => candidate,
    });
    assert.equal(second.recovered, false);
    assert.equal(second.reason, 'cooldown');

    // After reset (new process lifetime semantics), a failing probe stays
    // degraded and never replaces the active handle.
    resetDegradedRecoveryState();
    const failing = await maybeRecoverDegraded(shared, {
      configuredMode: 'turso',
      createProbe: () => { throw new Error('primary still down'); },
    });
    assert.equal(failing.recovered, false);
    assert.equal(failing.reason, 'primary-unavailable');
    assert.equal(shared.isDegraded, true);
    assert.equal(shared.current, candidate, 'failed probe never replaces the active handle');
  } finally {
    try { candidate.close(); } catch { /* already closed by a probe path */ }
    closeDb();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may defer; OS reclaims tmp */ }
  }
});
