/** Dual-store publication uses the same libSQL client/repository contract on
 * two separate disposable files and controlled WDI HTTP responses. No live
 * Turso credentials, developer cache or source requests are used. */
import './isolation.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStubWorldBank, useStubBaseUrl } from './helpers/stubWorldBank.js';

process.env.WB_RETRY_BASE_MS = '10';
process.env.INGEST_START_YEAR = '2024';
process.env.INGEST_END_YEAR = '2025';
process.env.WB_REFRESH_RETRY_DISABLED = '1';
process.env.WB_REFRESH_TRANSPORT_RETRY_DELAYS_MS = '10,20';
let stub, transform;
let ingest, repository, createMemoryDb;
const request = { startYear: 2024, endYear: 2025, indicators: ['nominal_current'] };

test.before(async () => {
  stub = await startStubWorldBank({ seriesRowsFor: (key, rows) => transform ? transform(key, rows) : rows });
  useStubBaseUrl(stub.baseUrl);
  ingest = await import('../src/wb/ingest.js');
  repository = await import('../src/db/repository.js');
  ({ createMemoryDb } = await import('../src/db/index.js'));
});
test.after(async () => { await stub.close(); });

async function pair() {
  const sqlite = await createMemoryDb();
  const turso = await createMemoryDb();
  const stores = { sqlite, turso };
  const unavailable = new Set();
  const sync = ingest.createRefreshSynchronization({
    identify: db => db === sqlite ? 'sqlite' : 'turso',
    open: async id => {
      if (unavailable.has(id)) throw new Error('Simulated target outage');
      return { db: stores[id], close() {} };
    },
  });
  return { sqlite, turso, sync, unavailable, async close() {
    await ingest.closeRefreshSynchronization(sync);
    sqlite.close(); turso.close(); transform = null;
  } };
}
async function values(db) {
  return (await db.execute(`SELECT i.metric_key,o.country_id,o.year,o.value,o.value_raw,o.wb_last_updated
    FROM observations o JOIN indicators i ON i.id=o.indicator_id ORDER BY i.metric_key,o.country_id,o.year`)).rows
    .map(row => [row.metric_key,row.country_id,row.year,row.value,row.value_raw,row.wb_last_updated]);
}
async function waitIdle() {
  const deadline = Date.now() + 20000;
  while (ingest.isRefreshInProgress()) {
    assert.ok(Date.now() < deadline, 'refresh must finish');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
async function runCount(db) { return Number((await db.execute('SELECT COUNT(*) AS n FROM fetch_runs')).rows[0].n); }
async function backdate(db) {
  await db.execute({ sql: "UPDATE fetch_runs SET completed_at=?1, progress_summary=CASE WHEN json_valid(progress_summary) THEN json_set(progress_summary, '$.sourceCheck.checkedAt', ?1) ELSE progress_summary END WHERE status='success'", args: [new Date(Date.now()-48*3600000).toISOString()] });
}

test('SQLite serving mode acquires once and commits each store separately', async () => {
  const fixture = await pair();
  const reference = await createMemoryDb();
  try {
    stub.reset();
    await ingest.refreshData({ ...request, db: reference });
    const oneSource = stub.requestCount();
    stub.reset();
    const started = performance.now();
    const result = await ingest.refreshData({ ...request, db: fixture.sqlite, sync: fixture.sync });
    const durationMs = performance.now()-started;
    assert.equal(stub.requestCount(), oneSource, 'one complete upstream acquisition');
    assert.equal(result.synchronization.sourceRequests, oneSource);
    assert.equal(result.status, 'success');
    assert.deepEqual(await values(fixture.sqlite), await values(fixture.turso));
    assert.deepEqual(await values(fixture.sqlite), await values(reference));
    assert.ok((await ingest.getCacheStatus(fixture.sqlite)).fresh);
    assert.ok((await ingest.getCacheStatus(fixture.turso)).fresh);
    assert.equal(fixture.sync.targets.turso.sourceRequests, 0);
    assert.equal(await runCount(fixture.sqlite), 1);
    assert.equal(await runCount(fixture.turso), 1);
    const { createApp } = await import('../src/server.js');
    const app = createApp({ shared: { current: fixture.sqlite, provider: 'sqlite', refreshSync: fixture.sync }, autoRefresh: false });
    const server = await new Promise(resolve => { const instance = app.listen(0,'127.0.0.1',()=>resolve(instance)); });
    try {
      const status = await (await fetch(`http://127.0.0.1:${server.address().port}/api/data-status?readOnly=1`)).json();
      assert.equal(status.database.provider,'sqlite');
      assert.equal(status.synchronization,undefined,'public status excludes internal synchronization details');
      const diagnostics=ingest.getSynchronizationStatus(fixture.sync);
      assert.equal(diagnostics.targets.find(target=>target.id==='turso').lastSuccessAt,(await ingest.getCacheStatus(fixture.turso)).lastSuccessAt);
      assert.equal(diagnostics.targets.find(target=>target.id==='sqlite').lastSuccessAt,status.lastSuccessAt);
    } finally { await new Promise(resolve=>server.close(resolve)); }
    stub.reset();
    assert.equal((await ingest.maybeAutoRefresh(fixture.sqlite,{sync:fixture.sync,checkReplica:true})).triggered,false);
    assert.equal(stub.requestCount(),0);
    console.log(JSON.stringify({ scenario: 'dual seed', sourceRequests: oneSource, durationMs,
      sqliteRows: result.rowsUpserted, tursoRows: fixture.sync.targets.turso.rowsUpserted }));
  } finally { reference.close(); await fixture.close(); }
});

test('a failed active publish does not stop a healthy peer and only the failed target resumes', async () => {
  const f=await pair();
  try {
    stub.reset(); await ingest.refreshData({...request,db:f.sqlite,sync:f.sync});
    await backdate(f.sqlite);
    const oldRows=await values(f.sqlite);
    const transaction=f.sqlite.transaction.bind(f.sqlite);
    f.sqlite.transaction=async (...args)=>{
      const tx=await transaction(...args);
      const batch=tx.batch.bind(tx);
      tx.batch=async statements=>{
        if(statements.some(statement=>String(statement.sql).includes('INSERT INTO observations'))) throw new Error('Simulated active write failure');
        return batch(statements);
      };
      return tx;
    };
    transform=(key,rows)=>key!=='nominal_current'?rows:rows.map(row=>row.countryiso3code==='IND'&&Number(row.date)===2025&&row.value!=null?{...row,value:Number(row.value)+17}:row);
    await assert.rejects(ingest.refreshData({...request,db:f.sqlite,sync:f.sync}),/active write failure/);
    assert.deepEqual(await values(f.sqlite),oldRows);
    assert.notDeepEqual(await values(f.turso),oldRows);
    assert.ok(f.sync.pending?.source?.complete);
    f.sqlite.transaction=transaction;
    f.sync.pending.dueAt=0;stub.reset();
    await ingest.maybeAutoRefresh(f.sqlite,{sync:f.sync,checkReplica:true,ignoreCooldown:true});
    await waitIdle();
    assert.equal(stub.requestCount(),0);
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
    assert.equal(await runCount(f.turso),2);
  } finally { await f.close(); }
});

test('partial acquisition has zero committed observation writes on both stores', async () => {
  const f=await pair();
  const options={...request,indicators:['nominal_current','total_current']};
  try {
    stub.reset(); await ingest.refreshData({...options,db:f.sqlite,sync:f.sync});
    const before=await values(f.sqlite);
    const old=(await ingest.getCacheStatus(f.sqlite)).lastSuccessAt;
    transform=(key,rows)=>key!=='nominal_current'?rows:rows.map(row=>row.countryiso3code==='IND'&&Number(row.date)===2025&&row.value!=null?{...row,value:Number(row.value)+21}:row);
    stub.reset(); stub.failNextMatching({substring:'/country/all/indicator/NY.GDP.MKTP.CD',status:500,times:100});
    const result=await ingest.refreshData({...options,db:f.sqlite,sync:f.sync});
    assert.equal(result.status,'partial');
    assert.equal(result.rowsUpserted,0);
    assert.equal((await repository.getLatestFetchRun(f.sqlite,{status:null})).rows_upserted,0);
    assert.equal((await repository.getLatestFetchRun(f.turso,{status:null})).rows_upserted,0);
    assert.equal((await ingest.getCacheStatus(f.sqlite)).lastSuccessAt,old);
    assert.deepEqual(await values(f.sqlite),before);
    assert.deepEqual(await values(f.turso),before);
    assert.equal(f.sync.pending?.source,null,'an incomplete candidate cannot be retained for publication');
    assert.equal(stub.requestsFor('/country/all/indicator/NY.GDP.PCAP.CD'),1);
  } finally { stub.reset(); await f.close(); }
});

test('switching active mode checks both stores with zero redundant observation writes', async () => {
  const f = await pair();
  try {
    stub.reset(); await ingest.refreshData({ ...request, db:f.sqlite, sync:f.sync });
    const sourceRequests = stub.requestCount();
    await backdate(f.sqlite); await backdate(f.turso);
    assert.equal((await ingest.getCacheStatus(f.sqlite)).refreshDue, true);
    assert.equal((await ingest.getCacheStatus(f.turso)).refreshDue, true);
    stub.reset();
    const result = await ingest.refreshData({ ...request, db:f.turso, sync:f.sync });
    assert.equal(stub.requestCount(),sourceRequests);
    assert.equal(result.rowsUpserted,0);
    assert.equal(f.sync.targets.sqlite.rowsUpserted,0);
    assert.equal(await runCount(f.sqlite),2);
    assert.equal(await runCount(f.turso),2);
    assert.ok((await ingest.getCacheStatus(f.sqlite)).fresh && (await ingest.getCacheStatus(f.turso)).fresh);
  } finally { await f.close(); }
});

test('a busy peer prevents duplicate acquisition and releases any earlier reservation', async () => {
  const f=await pair();
  try {
    const holder='external-peer-owner';
    assert.equal(await repository.acquireRefreshLock(f.turso,{holder}),true);
    stub.reset();
    await assert.rejects(ingest.refreshData({...request,db:f.sqlite,sync:f.sync}),{code:'REFRESH_IN_PROGRESS'});
    assert.equal(stub.requestCount(),0);
    assert.equal(await runCount(f.sqlite),0);
    assert.equal(await repository.acquireRefreshLock(f.sqlite,{holder:'probe'}),true);
    await repository.releaseRefreshLock(f.sqlite,'probe');
    await repository.releaseRefreshLock(f.turso,holder);
    await ingest.refreshData({...request,db:f.turso,sync:f.sync});
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
  } finally { await f.close(); }
});

test('a transient publication retry retains the coordinated lease and reuses the source', async () => {
  const f=await pair();
  try {
    const originalTransaction=f.sqlite.transaction.bind(f.sqlite);
    let injected=false;
    f.sqlite.transaction=async (...args)=>{
      const tx=await originalTransaction(...args);
      const batch=tx.batch.bind(tx);
      tx.batch=async statements=>{
        if(!injected && statements.some(statement=>String(statement.sql).includes('INSERT INTO observations'))) {
          injected=true;
          throw Object.assign(new Error('SERVER_ERROR: Server returned HTTP status 404'),{name:'LibsqlError',code:'SERVER_ERROR'});
        }
        return batch(statements);
      };
      return tx;
    };
    stub.reset();
    const result=await ingest.refreshData({...request,db:f.sqlite,sync:f.sync});
    assert.equal(injected,true);
    assert.equal(result.status,'success');
    assert.equal(stub.requestCount(),3);
    assert.equal(await runCount(f.sqlite),2);
    assert.equal(await runCount(f.turso),1);
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
    for(const db of [f.sqlite,f.turso]) {
      assert.equal(await repository.acquireRefreshLock(db,{holder:'probe'}),true);
      await repository.releaseRefreshLock(db,'probe');
    }
  } finally { await f.close(); }
});

test('unavailable peer leaves the active commit usable and retries just the peer with zero source requests', async () => {
  const f=await pair();
  try {
    f.unavailable.add('turso');stub.reset();
    const first=ingest.refreshData({...request,db:f.sqlite,sync:f.sync});
    await assert.rejects(ingest.refreshData({...request,db:f.turso,sync:f.sync}),{code:'REFRESH_IN_PROGRESS'});
    const result=await first;
    assert.equal(result.status,'success');
    const active=(await ingest.getCacheStatus(f.sqlite)).lastSuccessAt;
    assert.equal((await ingest.getCacheStatus(f.turso)).lastSuccessAt,null);
    assert.equal(f.sync.targets.turso.state,'failed');
    assert.ok(f.sync.pending?.source?.complete);
    f.unavailable.clear(); f.sync.pending.dueAt=0; stub.reset();
    const decision=await ingest.maybeAutoRefresh(f.sqlite,{sync:f.sync,checkReplica:true});
    assert.equal(decision.reason,'sync-retry');
    await waitIdle();
    assert.equal(stub.requestCount(),0);
    assert.equal(await runCount(f.sqlite),1);
    assert.equal((await ingest.getCacheStatus(f.sqlite)).lastSuccessAt,active);
    assert.ok((await ingest.getCacheStatus(f.turso)).fresh);
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
    assert.equal(f.sync.pending,null);
  } finally { await f.close(); }
});

test('peer publish failure preserves its old generation, then replays only failed writes', async () => {
  const f=await pair();
  try {
    stub.reset(); await ingest.refreshData({...request,db:f.turso,sync:f.sync});
    const oldRows=await values(f.sqlite);
    const oldSuccess=(await ingest.getCacheStatus(f.sqlite)).lastSuccessAt;
    const originalTransaction=f.sqlite.transaction.bind(f.sqlite);
    f.sqlite.transaction=async (...args) => {
      const tx=await originalTransaction(...args);
      const batch=tx.batch.bind(tx);
      tx.batch=async statements=>{
        if(statements.some(statement=>String(statement.sql).includes('INSERT INTO observations'))) throw new Error('Injected peer publication failure');
        return batch(statements);
      };
      return tx;
    };
    transform=(key,rows)=>key!=='nominal_current'?rows:rows.map(row=>row.countryiso3code==='IND'&&Number(row.date)===2025&&row.value!=null?{...row,value:Number(row.value)+42}:row);
    stub.reset();
    const result=await ingest.refreshData({...request,db:f.turso,sync:f.sync});
    assert.equal(result.status,'success');
    assert.equal(result.rowsUpserted,1);
    assert.deepEqual(await values(f.sqlite),oldRows);
    assert.equal((await ingest.getCacheStatus(f.sqlite)).lastSuccessAt,oldSuccess);
    assert.equal((await ingest.getCacheStatus(f.sqlite)).lastRun.status,'failed');
    assert.ok(f.sync.pending?.source?.complete);
    f.sqlite.transaction=originalTransaction;
    f.sync.pending.dueAt=0;stub.reset();
    await ingest.maybeAutoRefresh(f.turso,{sync:f.sync,checkReplica:true});
    await waitIdle();
    assert.equal(stub.requestCount(),0);
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
    assert.equal(f.sync.targets.sqlite.rowsUpserted,1);
    assert.equal(await runCount(f.turso),2);
    assert.equal(f.sync.pending,null);
  } finally { await f.close(); }
});

test('an equal stale peer inherits the validated source check without acquiring or changing observations', async () => {
  const f=await pair();
  try {
    stub.reset(); await ingest.refreshData({db:f.sqlite,sync:f.sync});
    await backdate(f.turso);
    const previous=(await ingest.getCacheStatus(f.sqlite)).lastSuccessAt;
    const oldRows=await values(f.sqlite);
    const oldState = await repository.getDatasetState(f.turso);
    stub.reset();
    const decision=await ingest.maybeAutoRefresh(f.sqlite,{sync:f.sync,checkReplica:true});
    assert.equal(decision.reason,'replica-stale');
    await waitIdle();
    assert.equal((await ingest.getCacheStatus(f.sqlite)).lastSuccessAt,previous);
    assert.equal((await ingest.getCacheStatus(f.turso)).lastSuccessAt,previous);
    assert.equal(stub.requestCount(),0);
    assert.equal(await runCount(f.sqlite),1);
    assert.equal(await runCount(f.turso),2);
    assert.equal(f.sync.targets.turso.rowsUpserted,0);
    assert.deepEqual(await repository.getDatasetState(f.turso),oldState);
    assert.deepEqual(await values(f.sqlite),oldRows);
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
    console.log(JSON.stringify({scenario:'equal stale peer', sourceRequests:stub.requestCount(), economicWrites:0}));
  } finally { await f.close(); }
});

test('full shared acquisition retains pagination proof and one source clock in both modes', async () => {
  const f=await pair();
  const { runIntegrityChecks } = await import('../src/services/integrity.js');
  try {
    for (const db of [f.sqlite,f.turso]) {
      stub.reset();
      const result=await ingest.refreshData({db,sync:f.sync});
      assert.equal(stub.requestCount(),41);
      assert.equal(result.synchronization.sourceRequests,41);
      const caches=await Promise.all([f.sqlite,f.turso].map(handle=>ingest.getCacheStatus(handle)));
      assert.equal(caches[0].lastSuccessAt,caches[1].lastSuccessAt);
      assert.equal(caches[0].sourceCheckId,caches[1].sourceCheckId);
      for (const handle of [f.sqlite,f.turso]) {
        const report=await runIntegrityChecks(handle);
        assert.equal(report.passed,true,JSON.stringify(report.checks.filter(check=>check.status==='fail')));
        const run=await repository.getLatestFetchRun(handle);
        assert.equal(repository.paginationProof(run).series.length,20);
        if (db!==handle) assert.equal(run.requests,0);
      }
      if (db===f.turso) assert.equal(result.rowsUpserted,0);
    }
    stub.reset();
    const result=await ingest.refreshData({db:f.sqlite,sync:f.sync,automatic:true,trigger:'ttl'});
    assert.equal(result.synchronization.sourceRequests,0,'freshness rechecked under leases');
    assert.equal(stub.requestCount(),0);
  } finally { await f.close(); }
});

test('legacy replay provenance failure is repaired from equal validated peer after restart', async () => {
  const f=await pair();
  const { runIntegrityChecks } = await import('../src/services/integrity.js');
  try {
    await ingest.refreshData({db:f.sqlite,sync:f.sync});
    const previous=(await ingest.getCacheStatus(f.sqlite)).lastSuccessAt;
    await f.turso.execute("UPDATE fetch_runs SET progress_summary=json_set(progress_summary,'$.sourceCheck.series',json('[null]')) WHERE status='success'");
    assert.equal((await runIntegrityChecks(f.turso)).passed,false,'malformed proof fails without throwing');
    assert.equal((await ingest.getCacheStatus(f.turso)).lastSuccessAt,null);
    await f.turso.execute("UPDATE fetch_runs SET progress_summary=json_remove(progress_summary,'$.sourceCheck') WHERE status='success'");
    const before=await repository.getDatasetState(f.turso);
    const failure=(await runIntegrityChecks(f.turso)).checks.find(check=>check.check==='G.pagination_provenance');
    assert.equal(failure.status,'fail');
    assert.equal((await ingest.getCacheStatus(f.turso)).lastSuccessAt,null);
    await ingest.closeRefreshSynchronization(f.sync);
    f.sync.nextCheckAt=0;
    stub.reset();
    await ingest.maybeAutoRefresh(f.turso,{sync:f.sync,checkReplica:true});
    await waitIdle();
    assert.equal(stub.requestCount(),0);
    assert.equal((await runIntegrityChecks(f.turso)).passed,true);
    assert.equal((await ingest.getCacheStatus(f.turso)).lastSuccessAt,previous);
    assert.deepEqual(await repository.getDatasetState(f.turso),before);
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
    console.log(JSON.stringify({scenario:'legacy evidence repair', sourceRequests:stub.requestCount(), economicWrites:0}));
  } finally { await f.close(); }
});

test('fresh validated Turso reconstructs an empty SQLite after cold wake', async () => {
  const f=await pair();
  const { runIntegrityChecks } = await import('../src/services/integrity.js');
  try {
    await ingest.refreshData({db:f.turso});
    const old=await ingest.getCacheStatus(f.turso);
    const start=performance.now(); stub.reset();
    await ingest.maybeAutoRefresh(f.turso,{sync:f.sync,checkReplica:true});
    await waitIdle();
    assert.equal(stub.requestCount(),0);
    assert.equal(await runCount(f.turso),1);
    assert.equal((await ingest.getCacheStatus(f.sqlite)).lastSuccessAt,old.lastSuccessAt);
    assert.equal((await runIntegrityChecks(f.sqlite)).passed,true);
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
    const rebuilt=await repository.getLatestFetchRun(f.sqlite);
    assert.equal(rebuilt.trigger,'peer');
    assert.equal(rebuilt.rows_upserted,old.observations);
    console.log(JSON.stringify({scenario:'empty peer reconstruction',sourceRequests:stub.requestCount(),economicWrites:rebuilt.rows_upserted,elapsedMs:Math.round(performance.now()-start)}));
  } finally { await f.close(); }
});

test('a stale SQLite with revised observations catches up from fresh Turso using a delta', async () => {
  const f=await pair();
  try {
    await ingest.refreshData({db:f.sqlite,sync:f.sync});
    await backdate(f.sqlite);
    transform=(key,rows)=>key!=='nominal_current'?rows:rows.map(row=>row.countryiso3code==='IND' && Number(row.date)===2025 && row.value!=null?{...row,value:Number(row.value)+42}:row);
    await ingest.refreshData({db:f.turso});
    const old=(await ingest.getCacheStatus(f.turso)).lastSuccessAt;
    const previousState=await repository.getDatasetState(f.sqlite);
    stub.reset();
    await ingest.maybeAutoRefresh(f.sqlite,{sync:f.sync,checkReplica:true});
    await waitIdle();
    assert.equal(stub.requestCount(),0);
    assert.equal((await ingest.getCacheStatus(f.sqlite)).lastSuccessAt,old);
    assert.equal((await repository.getLatestFetchRun(f.sqlite)).rows_upserted,1);
    assert.equal((await repository.getDatasetState(f.sqlite)).contentVersion,previousState.contentVersion+1);
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
    console.log(JSON.stringify({scenario:'stale divergent SQLite',sourceRequests:stub.requestCount(),economicWrites:1}));
  } finally { await f.close(); }
});

test('the first store respects the other store’s committed vintage before publishing', async () => {
  const f=await pair();
  try {
    stub.reset(); stub.setSeriesLastUpdated('2026-11-11');
    await ingest.refreshData({...request,db:f.sqlite});
    stub.setSeriesLastUpdated('2026-12-16');
    await ingest.refreshData({...request,db:f.turso});
    const previous=[await values(f.sqlite),await values(f.turso)];
    const success=[(await ingest.getCacheStatus(f.sqlite)).lastSuccessAt,(await ingest.getCacheStatus(f.turso)).lastSuccessAt];
    stub.reset();stub.setSeriesLastUpdated('2026-11-11');
    await assert.rejects(ingest.refreshData({...request,db:f.sqlite,sync:f.sync}),/older than the committed/);
    assert.deepEqual(await values(f.sqlite),previous[0]);
    assert.deepEqual(await values(f.turso),previous[1]);
    assert.equal((await ingest.getCacheStatus(f.sqlite)).lastSuccessAt,success[0]);
    assert.equal((await ingest.getCacheStatus(f.turso)).lastSuccessAt,success[1]);
    assert.equal(stub.requestCount(),5,'one targeted vintage recheck, no duplicate peer acquisition');
    const failed=await repository.getLatestFetchRun(f.sqlite,{status:null});
    const progress=repository.normalizeRefreshProgress(failed);
    assert.equal(progress.outcome,'source_deferred');
    assert.equal(progress.counts.failed,1);
    assert.equal(progress.timing.publicationMs,0);
    // Simulate a fresh process: the persisted cooldown survives the loss of its
    // pending replay and cannot immediately launch the same source acquisition.
    await ingest.closeRefreshSynchronization(f.sync);
    f.sync.nextCheckAt=0;
    stub.reset();
    const deferred=await ingest.maybeAutoRefresh(f.sqlite,{sync:f.sync,checkReplica:true});
    assert.equal(deferred.reason,'replica-retry-deferred');
    assert.equal(stub.requestCount(),0);
    // The newer serving store must still protect a lagging peer if the
    // serving store rejects the fetched response before publication.
    stub.setSeriesLastUpdated('2026-11-11');
    const sqliteRuns=await runCount(f.sqlite);
    await assert.rejects(ingest.refreshData({...request,db:f.turso,sync:f.sync}),/older than the committed/);
    assert.deepEqual(await values(f.sqlite),previous[0]);
    assert.deepEqual(await values(f.turso),previous[1]);
    assert.equal((await ingest.getCacheStatus(f.sqlite)).lastSuccessAt,success[0]);
    assert.equal((await ingest.getCacheStatus(f.turso)).lastSuccessAt,success[1]);
    assert.equal(await runCount(f.sqlite),sqliteRuns,'globally rejected source does not create a redundant peer run');
    assert.equal(f.sync.targets.sqlite.state,'deferred');
    stub.reset();stub.setSeriesLastUpdated('2026-12-16');
    await ingest.refreshData({...request,db:f.sqlite,sync:f.sync});
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
  } finally {stub.reset();await f.close();}
});

test('two fresh stores with divergent committed vintages reconcile once without a TTL hot loop', async () => {
  const f=await pair();
  try {
    stub.reset();stub.setSeriesLastUpdated('2026-11-11');
    await ingest.refreshData({db:f.sqlite});
    stub.setSeriesLastUpdated('2026-12-16');
    await ingest.refreshData({db:f.turso});
    assert.ok((await ingest.getCacheStatus(f.sqlite)).fresh && (await ingest.getCacheStatus(f.turso)).fresh);
    stub.reset();stub.setSeriesLastUpdated('2026-12-16');
    assert.equal((await ingest.maybeAutoRefresh(f.sqlite,{sync:f.sync,checkReplica:true})).reason,'replica-divergent');
    await waitIdle();
    assert.deepEqual(await values(f.sqlite),await values(f.turso));
    assert.equal(f.sync.targets.sqlite.rowsUpserted,0);
    assert.equal(f.sync.targets.turso.rowsUpserted,0);
    stub.reset();
    assert.equal((await ingest.maybeAutoRefresh(f.sqlite,{sync:f.sync,checkReplica:true})).triggered,false);
    assert.equal(stub.requestCount(),0);
  } finally {stub.reset();await f.close();}
});

test('source deadline preserves both generations and defers automatic acquisition until Retry-After', async () => {
  const f=await pair();
  const options={...request,indicators:['nominal_current','total_current']};
  try {
    stub.reset();await ingest.refreshData({...options,db:f.sqlite,sync:f.sync});
    await backdate(f.sqlite);await backdate(f.turso);
    const before=await values(f.sqlite);
    stub.reset();stub.failNextMatching({substring:'/country/all/indicator/NY.GDP.MKTP.CD',status:429,times:1,retryAfter:60});
    const started=Date.now();
    const result=await ingest.refreshData({...options,db:f.sqlite,sync:f.sync,sourceDeadlineAt:performance.now()+10000});
    assert.equal(result.status,'partial');
    assert.equal(result.rowsUpserted,0);
    assert.ok(f.sync.pending.retryNotBeforeMs>=started+60000);
    assert.deepEqual(await values(f.sqlite),before);
    assert.deepEqual(await values(f.turso),before);
    stub.reset();
    assert.equal((await ingest.maybeAutoRefresh(f.sqlite,{sync:f.sync,checkReplica:true,ignoreCooldown:true})).reason,'source-retry-deferred');
    assert.equal(stub.requestCount(),0);
  } finally {stub.reset();await f.close();}
});
