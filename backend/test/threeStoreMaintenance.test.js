/** Three distinct disposable stores, two independent long-lived backends, one counted WDI stub. */
import './isolation.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startStubWorldBank } from './helpers/stubWorldBank.js';

function worker(files, provider, baseUrl, ttl=24) {
  const child=fork(fileURLToPath(new URL('./helpers/threeStoreWorker.mjs',import.meta.url)),[],{
    execArgv:[],
    env:{...process.env,NODE_ENV:'test',TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:'',REFRESH_ADMIN_TOKEN:'fixture-admin',
      WORLD_BANK_API_BASE_URL:baseUrl,DB_MODE:provider==='sqlite'?'local':'turso',INGEST_START_YEAR:'2024',INGEST_END_YEAR:'2025',
      WB_MAX_RETRIES:'0',WB_REFRESH_RETRY_DISABLED:'1',CACHE_TTL_HOURS:String(ttl),FIXTURE_STORE_FILES:JSON.stringify(files),FIXTURE_SERVING_PROVIDER:provider},
    stdio:['ignore','pipe','pipe','ipc'],
  });
  let serial=0,logs=''; const pending=new Map();
  child.stdout.on('data',chunk=>{logs+=chunk;});child.stderr.on('data',chunk=>{logs+=chunk;});
  const ready=new Promise((resolve,reject)=>{
    child.on('message',message=>{
      if(message.ready){resolve(message.url);return;}
      const callback=pending.get(message.id);if(!callback)return;pending.delete(message.id);
      if(message.error)callback.reject(Object.assign(new Error(message.error.message),{code:message.error.code}));else callback.resolve(message.result);
    });
    child.once('error',reject);child.once('exit',code=>{const error=new Error(`Fixture worker exited ${code}: ${logs}`);reject(error);for(const cb of pending.values())cb.reject(error);pending.clear();});
  });
  const call=(command,args)=>new Promise((resolve,reject)=>{const id=++serial;pending.set(id,{resolve,reject});child.send({id,command,args});});
  const close=async()=>{
    if(child.exitCode!==null)return;
    const done=new Promise(resolve=>child.once('exit',resolve));
    if(child.connected){try{await call('close');}catch{child.kill();}}
    await done;
  };
  return {child,ready,call,close};
}

async function topology() {
  let revision=0;
  const stub=await startStubWorldBank({seriesRowsFor:(key,rows)=>key==='nominal_current'&&revision?rows.map(row=>row.countryiso3code==='IND'&&Number(row.date)===2025&&row.value!=null?{...row,value:Number(row.value)+revision}:row):rows});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wdi-three-store-'));
  const files={local:path.join(dir,'local.db'),hosted:path.join(dir,'hosted.db'),shared:path.join(dir,'shared.db')};
  let local,hosted;
  const launch=async (side,ttl=24)=>{const result=worker({sqlite:files[side],turso:files.shared},side==='local'?'sqlite':'turso',stub.baseUrl,ttl);await result.ready;if(side==='local')local=result;else hosted=result;return result;};
  return {stub,files,launch,async restartHosted(empty=false,ttl=24){
    await hosted.close();
    if(empty)for(const suffix of ['','-wal','-shm','-journal'])fs.rmSync(files.hosted+suffix,{force:true});
    return launch('hosted',ttl);
  },get local(){return local},get hosted(){return hosted},setRevision(value){revision=value;},async close(){
    await Promise.allSettled([local?.close(),hosted?.close()]);await stub.close();
    for(const file of Object.values(files))for(const suffix of ['','-wal','-shm','-journal'])try{fs.rmSync(file+suffix,{force:true});}catch{}
    try{fs.rmdirSync(dir);}catch{}
  }};
}

async function statusVisits(worker) {
  const base=await worker.ready;
  for(let i=0;i<3;i++){
    const response=await fetch(`${base}/api/data-status?readOnly=1`);
    assert.equal(response.status,200);const status=await response.json();assert.equal(status.integrity.passed,true);
    assert.equal(status.lastRefresh?.summary?.sourceCheck?.origin,undefined);
  }
}

async function assertConverged(f,check) {
  const local=await f.local.call('status'), hosted=await f.hosted.call('status');
  for(const store of [local.sqlite,local.turso,hosted.sqlite,hosted.turso]){
    assert.equal(store.checkId,check.checkId);assert.equal(store.clock,check.clock);assert.equal(store.proof,true);
  }
  return {local,hosted};
}

async function assertContent(f) {
  const local=await f.local.call('compare'),hosted=await f.hosted.call('compare');
  assert.equal(local.identical,true);assert.equal(hosted.identical,true);
  assert.equal(local.fingerprints.a,hosted.fingerprints.a);
  for(const [worker,provider] of [[f.local,'sqlite'],[f.local,'turso'],[f.hosted,'sqlite']]){
    const report=await worker.call('health',{provider});assert.equal(report.passed,true);
  }
  return {local,hosted};
}

// The fixture uses the local libSQL native pool where production uses remote
// Turso. After write contention the native pool can retain its old read
// snapshot, even after the winner commits. Independently read the shared
// file, and restore a current connection only if the old fixture client
// is stale or busy. The committed data and originating-request count stay
// authoritative. Do not replace or restart either worker/coordinator.
async function committedSharedAfterContention(f) {
  const committed=(await f.local.call('freshStatus')).turso;
  assert.ok(committed.proof && committed.fresh);
  for(const [side,worker] of [['local',f.local],['hosted',f.hosted]]) {
    let observed=null;
    try {observed=(await worker.call('status')).turso;}
    catch(error) {if(!/^SQLITE_(BUSY|LOCKED)(?:_|$)/.test(error.code??''))throw error;}
    if(observed?.checkId===committed.checkId && observed.clock===committed.clock && observed.locked===committed.locked)continue;
    console.log(JSON.stringify({scenario:'confirmed native fixture shared-client snapshot recovery',side,
      clientCheckId:observed?.checkId??null,committedCheckId:committed.checkId,clientLocked:observed?.locked??null,committedLocked:committed.locked}));
    await worker.call('reconnectShared');
    const restored=(await worker.call('status')).turso;
    assert.equal(restored.checkId,committed.checkId);assert.equal(restored.clock,committed.clock);
  }
  return committed;
}

async function reconcileAfterContendingTicks(f,check) {
  for(let attempt=0;attempt<4;attempt++) {
    const ticks=[await f.local.call('tick'),await f.hosted.call('tick')];
    const states=[await f.local.call('freshStatus'),await f.hosted.call('freshStatus')];
    assert.ok(states.every(state=>state.turso.checkId===check.checkId && state.turso.clock===check.clock));
    assert.equal(f.stub.requestCount(),41);
    if(states.every(state=>state.sqlite.checkId===check.checkId && state.sqlite.clock===check.clock)) {
      await committedSharedAfterContention(f);
      return assertConverged(f,check);
    }
    console.log(JSON.stringify({scenario:'post-contention peer maintenance',attempt:attempt+1,
      decisions:ticks.map(tick=>tick.decision),coordination:ticks.map(tick=>tick.sync.decision),states}));
    await committedSharedAfterContention(f);
  }
  assert.fail('previous acquisition did not converge through bounded maintenance ticks');
}

test('manual local refresh supersedes a fresh but older independent hosted SQLite without a second acquisition', {timeout:120000},async()=>{
  const f=await topology();
  try {
    // Hosted SQLite retains a valid older check with a different observation.
    // Both visible databases are then seeded identically before the measured manual action.
    f.setRevision(-17);await f.launch('hosted');await f.hosted.call('manual');
    f.setRevision(0);await f.launch('local');await f.local.call('manual');
    f.stub.reset();await f.local.call('resetMetrics');await f.hosted.call('resetMetrics');
    const base=await f.local.ready;
    const response=await fetch(`${base}/api/data/refresh`,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer fixture-admin'},body:'{}'});
    assert.equal(response.status,200,await response.text().then(s=>s.slice(0,300)));
    const check=(await f.local.call('status')).turso;
    assert.equal(f.stub.requestCount(),41);
    const ticks=[];for(let i=0;i<3;i++){ticks.push(await f.hosted.call('tick'));await f.local.call('tick');}
    await statusVisits(f.local);await statusVisits(f.hosted);
    const after={local:await f.local.call('status'),hosted:await f.hosted.call('status')};
    console.log(JSON.stringify({scenario:'manual local, fresh divergent third store',manualCheck:check,sourceRequests:f.stub.requestCount(),after,ticks,metrics:{local:await f.local.call('metrics'),hosted:await f.hosted.call('metrics')}}));
    assert.equal(f.stub.requestCount(),41,'fresh manual acquisition governs all three stores');
    await assertConverged(f,check);
    assert.equal(after.hosted.turso.runId,check.runId,'no repeated Turso publication');
    assert.equal(after.local.sqlite.upserts,0);assert.equal(after.hosted.turso.upserts,0);
    assert.equal(after.hosted.sqlite.upserts,1,'only the differing replica observation is written');
    const comparison=await assertContent(f);
    console.log(JSON.stringify({scenario:'three-store full content and integrity proof',comparison}));
  }finally{await f.close();}
});


test('ordinary three-store lifecycle preserves identity through both manual directions, cold wakes, retries and real expiry', {timeout:180000},async()=>{
  const f=await topology();
  try {
    await f.launch('local');await f.local.call('manual');await f.launch('hosted');await f.hosted.call('tick');
    let check=(await f.local.call('status')).turso;await assertConverged(f,check);
    f.stub.reset();await f.local.call('resetMetrics');await f.hosted.call('resetMetrics');
    await f.hosted.call('manual');check=(await f.hosted.call('status')).turso;
    assert.equal(f.stub.requestCount(),41);
    await f.local.call('queued');await f.hosted.call('tick');await assertConverged(f,check);
    assert.equal(f.stub.requestCount(),41);
    assert.equal((await f.hosted.call('status')).turso.runId,check.runId);
    const unchangedMetrics={local:await f.local.call('metrics'),hosted:await f.hosted.call('metrics')};
    for(const metric of [...Object.values(unchangedMetrics.local),...Object.values(unchangedMetrics.hosted)])assert.equal(metric.observationRowsAffected,0);
    console.log(JSON.stringify({scenario:'healthy manual acquisition, three stores',sourceRequests:41,automaticSourceRequests:0,unchangedMetrics,checkId:check.checkId}));
    await assertContent(f);
    // Status visits and idle ticks on a healthy topology perform zero writes.
    await f.local.call('tick');await f.hosted.call('tick');
    await f.local.call('resetMetrics');await f.hosted.call('resetMetrics');
    const idleRuntimeBefore={local:await f.local.call('runtimeMetrics'),hosted:await f.hosted.call('runtimeMetrics')};
    const idle=[];for(let i=0;i<5;i++){const result=await Promise.all([f.hosted.call('tick'),f.local.call('tick')]);idle.push(result.map(item=>item.elapsedMs));}
    const idleMetrics={local:await f.local.call('metrics'),hosted:await f.hosted.call('metrics')};
    const idleRuntimeAfter={local:await f.local.call('runtimeMetrics'),hosted:await f.hosted.call('runtimeMetrics')};
    for(const metric of [...Object.values(idleMetrics.local),...Object.values(idleMetrics.hosted)])assert.equal(metric.rowsAffected,0);
    await statusVisits(f.local);await statusVisits(f.hosted);await assertConverged(f,check);
    console.log(JSON.stringify({scenario:'idle maintenance',idleMetrics,idleRuntimeBefore,idleRuntimeAfter,idleDurationsMs:idle}));
    // Ordinary cold wake and a lost ephemeral file both reconstruct the original proof.
    await f.restartHosted();await f.hosted.call('tick');await assertConverged(f,check);
    for(let i=0;i<2;i++){await f.restartHosted(true);await f.hosted.call('tick');await assertConverged(f,check);}
    assert.equal(f.stub.requestCount(),41);
    console.log(JSON.stringify({scenario:'repeated hosted restarts and reconstruction',sourceRequests:f.stub.requestCount()}));
    // A legacy or damaged proof is repaired from the healthy hub without source calls.
    await f.hosted.call('malform',{provider:'sqlite'});await f.hosted.call('tick');await assertConverged(f,check);
    // Losing peer access within TTL cannot create new source work.
    await f.hosted.call('unavailable',{value:true});await f.hosted.call('tick');
    await f.hosted.call('unavailable',{value:false});await f.hosted.call('retryNow');await f.hosted.call('tick');await assertConverged(f,check);
    assert.equal(f.stub.requestCount(),41);
    // Exact age arithmetic under isolated 1/12/24/48-hour configurations.
    const checkedAt=Date.parse(check.clock);
    for(const ttl of [1,12,24,48]){
      const boundary=checkedAt+ttl*3600000;
      assert.deepEqual(await f.local.call('boundary',{ttl,now:boundary-1}),{fresh:true,refreshDue:false});
      assert.deepEqual(await f.local.call('boundary',{ttl,now:boundary}),{fresh:false,refreshDue:true});
      assert.deepEqual(await f.hosted.call('boundary',{ttl,now:boundary+1}),{fresh:false,refreshDue:true});
    }
    console.log(JSON.stringify({scenario:'temporary peer outage and malformed proof',sourceRequests:f.stub.requestCount()}));
    // Shared proof actually expires; competing automatic coordinators make one acquisition.
    const past=new Date(Date.now()-24*3600000-1000).toISOString();
    await f.local.call('age',{provider:'sqlite',time:past});await f.local.call('age',{provider:'turso',time:past});await f.hosted.call('age',{provider:'sqlite',time:past});
    f.stub.reset();await Promise.all([f.local.call('tick'),f.hosted.call('tick')]);
    assert.equal(f.stub.requestCount(),41,'one coordinated acquisition after actual expiry');
    check=await committedSharedAfterContention(f);
    await reconcileAfterContendingTicks(f,check);
    assert.equal(f.stub.requestCount(),41);
    await assertContent(f);
    console.log(JSON.stringify({scenario:'three-store lifecycle, idle probes, cold reconstruction and expiry',idleMetrics,idleRuntimeBefore,idleRuntimeAfter,idleDurationsMs:idle,expiryRequests:f.stub.requestCount(),check}));
  }finally{await f.close();}
});

test('pending private stage cannot supersede a newer validated acquisition on shared Turso', {timeout:120000},async()=>{
  const f=await topology();
  try {
    await f.launch('local');await f.local.call('manual');await f.launch('hosted');await f.hosted.call('tick');
    f.setRevision(-17);
    await f.local.call('unavailable',{value:true});await f.local.call('manual');
    const old=(await f.local.call('status')).sqlite;
    f.setRevision(19);
    await f.hosted.call('manual');const newer=(await f.hosted.call('status')).turso;
    assert.notEqual(old.checkId,newer.checkId);assert.ok(newer.clock>old.clock);
    f.stub.reset();await f.local.call('unavailable',{value:false});assert.equal(await f.local.call('retryNow'),true);
    await f.local.call('tick');await assertConverged(f,newer);
    const comparison=await assertContent(f);
    assert.equal(f.stub.requestCount(),0);assert.equal((await f.hosted.call('status')).turso.runId,newer.runId);
    assert.equal((await f.local.call('status')).sqlite.upserts,1,'the older private value is corrected from the newer committed proof');
    console.log(JSON.stringify({scenario:'superseded staged retry',old:old.checkId,newer:newer.checkId,sourceRequests:f.stub.requestCount(),comparison}));
  }finally{await f.close();}
});


test('interrupted committed-peer publication retains the old SQLite clock and retries without source acquisition', {timeout:120000},async()=>{
  const f=await topology();
  try {
    await f.launch('local');await f.local.call('manual');await f.launch('hosted');await f.hosted.call('tick');
    const old=(await f.hosted.call('status')).sqlite;
    await f.local.call('manual');const check=(await f.local.call('status')).turso;
    f.stub.reset();await f.hosted.call('failAudit');await f.hosted.call('tick');
    const interrupted=(await f.hosted.call('status')).sqlite;
    assert.equal(interrupted.clock,old.clock);assert.equal(interrupted.checkId,old.checkId);
    assert.equal(f.stub.requestCount(),0);
    // Simulate the already-eligible retry after the normal failure cooldown.
    await f.hosted.call('queued');await assertConverged(f,check);
    assert.equal(f.stub.requestCount(),0);
  }finally{await f.close();}
});


test('queued automatic work waits for the manual shared lease and abandons acquisition after delayed publication', {timeout:120000},async()=>{
  const f=await topology();
  try {
    await f.launch('local');await f.local.call('manual');await f.launch('hosted');await f.hosted.call('tick');
    const past=new Date(Date.now()-24*3600000-1000).toISOString();
    for(const id of ['sqlite','turso'])await f.local.call('age',{provider:id,time:past});
    await f.hosted.call('age',{provider:'sqlite',time:past});
    f.stub.reset();await f.local.call('delayCommit',{ms:250});
    const manual=f.local.call('manual');
    const deadline=Date.now()+15000;while(!f.stub.requestCount()){assert.ok(Date.now()<deadline);await new Promise(resolve=>setTimeout(resolve,20));}
    // The first request proves the manual coordinator owns its shared lease.
    try { await f.hosted.call('queued'); } catch(error) { assert.equal(error.code,'REFRESH_IN_PROGRESS'); }
    await manual;const check=(await f.local.call('status')).turso;
    await f.hosted.call('queued');await assertConverged(f,check);
    assert.equal(f.stub.requestCount(),41);
    assert.equal((await f.hosted.call('status')).turso.runId,check.runId);
    console.log(JSON.stringify({scenario:'manual with delayed shared commit and queued automatic work',sourceRequests:f.stub.requestCount(),checkId:check.checkId}));
  }finally{await f.close();}
});

test('missing validated source evidence on every store permits one specifically recorded integrity recovery', {timeout:120000},async()=>{
  const f=await topology();
  try {
    await f.launch('local');await f.local.call('manual');await f.launch('hosted');await f.hosted.call('tick');
    for(const id of ['sqlite','turso'])await f.local.call('malform',{provider:id});
    await f.hosted.call('malform',{provider:'sqlite'});
    f.stub.reset();await f.local.call('tick');const check=(await f.local.call('status')).turso;
    assert.equal(f.stub.requestCount(),41);assert.equal(check.origin.reason,'recovery:SOURCE_EVIDENCE_UNVERIFIED');
    await f.hosted.call('tick');assert.equal(f.stub.requestCount(),41);await assertConverged(f,check);
    console.log(JSON.stringify({scenario:'all acquisition evidence invalid: recovery',sourceRequests:f.stub.requestCount(),origin:check.origin}));
  }finally{await f.close();}
});


for(const ttl of [1,12,48])test(`coordinated automatic admission with configured ${ttl} hour TTL`, {timeout:120000},async()=>{
  const f=await topology();
  try {
    await f.launch('local',ttl);await f.local.call('manual');await f.launch('hosted',ttl);await f.hosted.call('tick');
    const check=(await f.local.call('status')).turso;
    f.stub.reset();
    const ageAll=async time=>{
      await f.local.call('age',{provider:'sqlite',time});await f.local.call('age',{provider:'turso',time});await f.hosted.call('age',{provider:'sqlite',time});
    };
    await ageAll(new Date(Date.now()-ttl*3600000+60000).toISOString());
    await Promise.all([f.local.call('tick'),f.hosted.call('tick')]);
    assert.equal(f.stub.requestCount(),0);
    assert.equal((await f.local.call('status')).turso.checkId,check.checkId);
    await ageAll(new Date(Date.now()-ttl*3600000-1000).toISOString());
    await Promise.all([f.local.call('tick'),f.hosted.call('tick')]);
    assert.equal(f.stub.requestCount(),41);
    const newer=await committedSharedAfterContention(f);
    assert.notEqual(newer.checkId,check.checkId);
    await reconcileAfterContendingTicks(f,newer);
    assert.equal(f.stub.requestCount(),41);
    console.log(JSON.stringify({scenario:'configured TTL admission',ttlHours:ttl,beforeExpirySourceRequests:0,afterExpirySourceRequests:41}));
  }finally{await f.close();}
});
