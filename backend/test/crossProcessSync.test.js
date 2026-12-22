/** Separate application processes share the Turso-equivalent lease while
 * maintaining different local SQLite files. All endpoints are disposable. */
import './isolation.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createClient } from '@libsql/client';
import { startStubWorldBank, useStubBaseUrl } from './helpers/stubWorldBank.js';

const worker = `
  import { once } from 'node:events';
  import { pathToFileURL } from 'node:url';
  import { createClient } from '@libsql/client';
  import { createRefreshSynchronization, refreshData, closeRefreshSynchronization } from './src/wb/ingest.js';
  const files=JSON.parse(process.env.FIXTURE_SYNC_FILES);
  const stores=Object.fromEntries(Object.entries(files).map(([id,file])=>[id,createClient({url:pathToFileURL(file).href})]));
  const sync=createRefreshSynchronization({identify:db=>db===stores.sqlite?'sqlite':'turso',open:async id=>({db:stores[id],close(){}})});
  console.log('READY');
  await once(process.stdin,'data');
  process.stdin.destroy();
  try {
    const result=await refreshData({db:stores[process.env.FIXTURE_SYNC_ACTIVE], sync, automatic:true, trigger:'ttl'});
    console.log(JSON.stringify({status:result.status,sourceRequests:result.synchronization.sourceRequests}));
  } catch(error) {
    console.log(JSON.stringify({status:error.code ?? error.name}));
    if(error.code!=='REFRESH_IN_PROGRESS')process.exitCode=1;
  } finally {await closeRefreshSynchronization(sync);for(const db of Object.values(stores))db.close();}
`;

function launch(files, active) {
  const child=spawn(process.execPath,['--input-type=module','-e',worker],{
    cwd:new URL('../',import.meta.url),env:{...process.env,NODE_ENV:'test',TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:'',
      FIXTURE_SYNC_FILES:JSON.stringify(files),FIXTURE_SYNC_ACTIVE:active},stdio:['pipe','pipe','pipe'],
  });
  let stdout='', stderr='';
  let readyResolve,readyReject;
  const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;});
  child.stdout.on('data',chunk=>{stdout+=chunk;if(stdout.includes('READY'))readyResolve();});
  child.stderr.on('data',chunk=>{stderr+=chunk;});
  const done=new Promise((resolve,reject)=>{
    child.on('error',error=>{readyReject(error);reject(error);});
    child.on('exit',code=>{
      if(!stdout.includes('READY'))readyReject(new Error(stderr||'Fixture worker stopped before readiness'));
      if(code!==0){reject(new Error(stderr||stdout));return;}
      resolve(JSON.parse(stdout.trim().split('\n').at(-1)));
    });
  });
  return {child,ready,done};
}

test('separate local and hosted processes share exactly one acquisition and reconcile both SQLite peers', {timeout:60000}, async () => {
  const stub=await startStubWorldBank();useStubBaseUrl(stub.baseUrl);
  Object.assign(process.env,{INGEST_START_YEAR:'2024',INGEST_END_YEAR:'2025',WB_MAX_RETRIES:'0',CACHE_TTL_HOURS:'24'});
  const {initDatabase}=await import('../src/db/index.js');
  const ingest=await import('../src/wb/ingest.js');
  const repo=await import('../src/db/repository.js');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'wdi-shared-coordination-'));
  const files={local:path.join(directory,'local.db'),hosted:path.join(directory,'hosted.db'),shared:path.join(directory,'shared.db')};
  const handles=[];const workers=[];
  try {
    for(const file of Object.values(files)){
      const db=createClient({url:pathToFileURL(file).href});await initDatabase(db,{localFile:true});db.close();
    }
    workers.push(launch({sqlite:files.local,turso:files.shared},'sqlite'),launch({sqlite:files.hosted,turso:files.shared},'turso'));
    await Promise.all(workers.map(w=>w.ready));
    workers.forEach(w=>w.child.stdin.end('\n'));
    const results=await Promise.all(workers.map(w=>w.done));
    assert.ok(results.some(result=>result.status==='success'),JSON.stringify(results));
    assert.ok(results.every(result=>['success','REFRESH_IN_PROGRESS'].includes(result.status)));
    assert.equal(stub.requestCount(),41,'exactly one source acquisition across both processes');
    const shared=createClient({url:pathToFileURL(files.shared).href});handles.push(shared);
    const clock=(await ingest.getCacheStatus(shared)).lastSuccessAt;
    for(const file of [files.local,files.hosted]){
      const sqlite=createClient({url:pathToFileURL(file).href});handles.push(sqlite);
      const sync=ingest.createRefreshSynchronization({identify:db=>db===sqlite?'sqlite':'turso',open:async()=>({db:shared,close(){}})});
      try {
        await ingest.refreshData({db:sqlite,sync,automatic:true,trigger:'ttl'});
        const comparison=await repo.compareDatasetContent(sqlite,shared,{compareVintages:true});
        assert.equal(comparison.identical,true);
        assert.equal((await ingest.getCacheStatus(sqlite)).lastSuccessAt,clock);
        assert.equal((await ingest.getCacheStatus(sqlite)).paginationVerified,true);
      } finally {await ingest.closeRefreshSynchronization(sync);}
    }
    assert.equal(stub.requestCount(),41,'recovery requires no second acquisition');
    console.log(JSON.stringify({scenario:'separate processes',results,sourceRequests:stub.requestCount(),sharedClock:clock}));
  } finally {
    for(const {child} of workers)if(child.exitCode===null)child.kill();
    for(const db of handles)db.close();
    await stub.close();
    // Windows may briefly retain native SQLite file handles after child exit.
    for(const file of Object.values(files))for(const suffix of ['','-wal','-shm','-journal']){
      try{fs.rmSync(file+suffix,{force:true});}catch{}
    }
    try{fs.rmdirSync(directory);}catch{}
  }
});
