/** Isolated long-lived worker for the three-physical-store maintenance tests. */
import { createClient } from '@libsql/client';
import { pathToFileURL } from 'node:url';
import { observeDatabase } from '../../src/db/metrics.js';
import { initDatabase } from '../../src/db/index.js';
import * as ingest from '../../src/wb/ingest.js';
import * as repo from '../../src/db/repository.js';
import { createApp } from '../../src/server.js';
import { persistVerifiedGeneration } from '../../src/services/maintenance.js';
import { runIntegrityChecks } from '../../src/services/integrity.js';
const files = JSON.parse(process.env.FIXTURE_STORE_FILES);
const provider = process.env.FIXTURE_SERVING_PROVIDER;
const observed = {}, clients = {};
for (const [id, file] of Object.entries(files)) {
  const client = createClient({ url: pathToFileURL(file).href });
  await initDatabase(client, { localFile: true });
  clients[id] = client; observed[id] = observeDatabase(client);
}
const stores = Object.fromEntries(Object.entries(observed).map(([id, value]) => [id, value.db]));
let unavailable = false;
let failAudit = false;
let commitDelayMs = 0;
const originalSharedTransaction = clients.turso.transaction.bind(clients.turso);
clients.turso.transaction = async (...args) => {
  const tx = await originalSharedTransaction(...args);
  if (commitDelayMs && args[0] !== 'read') {
    const commit = tx.commit.bind(tx), delay = commitDelayMs; commitDelayMs=0;
    tx.commit = async () => { await new Promise(resolve=>setTimeout(resolve,delay)); return commit(); };
  }
  return tx;
};
const originalTransaction = clients.sqlite.transaction.bind(clients.sqlite);
clients.sqlite.transaction = async (...args) => {
  const tx = await originalTransaction(...args);
  if (!failAudit) return tx;
  const execute = tx.execute.bind(tx), batch = tx.batch.bind(tx);
  const check = statements => {
    if (failAudit && statements.some(statement => /INSERT INTO ingest_year_stats/i.test(typeof statement === 'string' ? statement : statement.sql))) {
      failAudit = false; throw new Error('fixture interrupted peer publication');
    }
  };
  tx.execute = async statement => { check([statement]); return execute(statement); };
  tx.batch = async statements => { check(statements); return batch(statements); };
  return tx;
};
const sync = ingest.createRefreshSynchronization({ identify: db => db === stores.sqlite ? 'sqlite' : 'turso',
  open: async id => { if (unavailable) throw new Error('fixture peer unavailable'); return {db: stores[id],close(){}}; } });
const db = stores[provider];
const shared = {current: db, provider, refreshSync: sync};
const server = await new Promise(resolve => { const s=createApp({shared,autoRefresh:true}).listen(0,'127.0.0.1',()=>resolve(s)); });
const waitIdle = async () => {
  const deadline=Date.now()+60000;
  while (ingest.isRefreshInProgress()) {
    if (Date.now()>=deadline) throw new Error('Worker refresh timed out');
    await new Promise(resolve=>setTimeout(resolve,20));
  }
};
const getStatus = async (handles=stores) => {
  const result={};
  for (const [id,handle] of Object.entries(handles)) {
    const cache=await ingest.getCacheStatus(handle), state=await repo.getDatasetState(handle), run=await repo.getLatestFetchRun(handle);
    const lock=await repo.refreshLockStatus(handle);
    result[id]={clock:cache.lastSuccessAt,checkId:cache.sourceCheckId,proof:cache.paginationVerified,observations:cache.observations,locked:!!lock?.locked,
      fresh:cache.fresh,generation:state?.contentVersion,runId:run?.id,trigger:run?.trigger,upserts:run?.rows_upserted,origin:repo.paginationProof(run)?.origin??null,
      sourceRequests:repo.parseProgressSummary(run?.progress_summary)?.timing?.sourceRequests};
  }
  return result;
};
process.send({ready:true,url:`http://127.0.0.1:${server.address().port}`});
process.on('message',async({id,command,args={}})=>{
  try {
    let result;
    if(command==='manual') result=await ingest.refreshData({db,sync,trigger:'manual',...args});
    else if(command==='tick') {
      sync.nextCheckAt=0; // Simulate the next regular 60-second tick without real-time waiting.
      const start=performance.now();
      const decision=await ingest.maybeAutoRefresh(db,{sync,checkReplica:true,...args});await waitIdle();
      let maintenanceDeferred = null;
      try { await persistVerifiedGeneration(db); } catch(error) {
        // Production's maintenance owner catches and defers these transient
        // database errors; a file-backed coordination fixture can encounter
        // SQLite busy while the other worker commits.
        if (!['SQLITE_BUSY','SQLITE_LOCKED'].includes(error.code)) throw error;
        maintenanceDeferred=error.code;
      }
      result={decision,maintenanceDeferred,elapsedMs:performance.now()-start,sync:ingest.getSynchronizationStatus(sync)};
    } else if(command==='queued') { result=await ingest.refreshData({db,sync,automatic:true,trigger:'ttl',...args}); }
    else if(command==='status') result=await getStatus();
    else if(command==='freshStatus') {
      const handles=Object.fromEntries(Object.entries(files).map(([key,file])=>[key,createClient({url:pathToFileURL(file).href})]));
      try {result=await getStatus(handles);} finally {for(const handle of Object.values(handles))handle.close();}
    }
    else if(command==='reconnectShared') {
      if(ingest.isRefreshInProgress())throw new Error('Fixture shared client still owns active work');
      await clients.turso.reconnect();result=true;
    }
    else if(command==='health') result=await runIntegrityChecks(stores[args.provider ?? provider]);
    else if(command==='compare') result=await repo.compareDatasetContent(stores.sqlite,stores.turso,{compareVintages:true});
    else if(command==='boundary') {const status=await ingest.getCacheStatus(db,{ttlHours:args.ttl,now:args.now});result={fresh:status.fresh,refreshDue:status.refreshDue};}
    else if(command==='age') {
      const handle=stores[args.provider??provider],run=await repo.getLatestFetchRun(handle);
      await handle.execute({sql:"UPDATE fetch_runs SET progress_summary=json_set(progress_summary,'$.sourceCheck.checkedAt',?) WHERE id=?",args:[args.time,run.id]});result=true;
    }
    else if(command==='malform') {const handle=stores[args.provider??provider], run=await repo.getLatestFetchRun(handle);
      await handle.execute({sql:"UPDATE fetch_runs SET progress_summary=json_set(progress_summary,'$.sourceCheck.series',json('[null]')) WHERE id=?",args:[run.id]});result=true;}
    else if(command==='resetMetrics') {for(const value of Object.values(observed))value.reset();result=true;}
    else if(command==='runtimeMetrics') result={cpu:process.cpuUsage(),memory:process.memoryUsage()};
    else if(command==='metrics') result=Object.fromEntries(Object.entries(observed).map(([k,v])=>[k,v.snapshot()]));
    else if(command==='delayCommit') {commitDelayMs=args.ms;result=true;}
    else if(command==='failAudit') {failAudit=true;result=true;}
    else if(command==='unavailable') {unavailable=args.value;result=true;}
    else if(command==='retryNow') {if(sync.pending)sync.pending.dueAt=0;result=Boolean(sync.pending);}
    else if(command==='close') {
      await new Promise(resolve=>server.close(resolve));await ingest.closeRefreshSynchronization(sync);
      for(const handle of Object.values(stores))handle.close();process.send({id,result:true});process.disconnect();return;
    } else throw new Error('Unknown fixture command');
    // Avoid shipping observation staging arrays or request internals over IPC.
    if(command==='manual'||command==='queued') result={status:result.status,synchronization:result.synchronization,rowsUpserted:result.rowsUpserted};
    process.send({id,result});
  }catch(error){process.send({id,error:{code:error.code??null,message:`${provider}/${command}: ${error.message}`}});}
});

process.once('disconnect',()=>{if(server.listening)server.close();for(const handle of Object.values(stores))try{handle.close()}catch{}});
