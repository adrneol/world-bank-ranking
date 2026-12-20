/**
 * PHASE 6C-1: development safety guardrails.
 *
 * The ingest CLI must refuse Turso-targeted runs without explicit --force so
 * ordinary local testing can never rewrite production data. Pure predicate
 * tests (no database, no network).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFile } from 'node:child_process';
import { createServer } from 'node:http';

import { shouldProceed } from '../src/scripts/ingest.js';

test('local targets always proceed', () => {
  assert.equal(shouldProceed({ mode: 'local' }, { force: false }), true);
  assert.equal(shouldProceed({ mode: 'local' }, { force: true }), true);
  assert.equal(shouldProceed({ mode: 'local' }, {}), true);
});

test('production SQLite durability declaration requires an existing writable enclosing directory', async () => {
  const { persistentLocalStorageAvailable } = await import('../src/db/index.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wdi-persistent-fixture-'));
  try {
    const file = path.join(directory, 'backup.db');
    assert.equal(persistentLocalStorageAvailable(file, directory), true);
    assert.equal(persistentLocalStorageAvailable(file, ''), false);
    assert.equal(persistentLocalStorageAvailable(file, path.join(directory, 'missing')), false);
    assert.equal(persistentLocalStorageAvailable(path.join(os.tmpdir(), 'outside-backup.db'), directory), false);
  } finally { fs.rmdirSync(directory); }
});

test('hosted local mode opens only a database on declared persistent storage', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wdi-hosted-local-'));
  const file = path.join(directory, 'local.db');
  const source = `import { getDb, closeDb } from './src/db/index.js';
    try { getDb(); closeDb(); } catch (error) { console.error(error.code); process.exitCode = 1; }`;
  const run = mount => spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production', DB_MODE: 'local', DATABASE_FILE: file,
      SQLITE_PERSISTENT_DIRECTORY: mount, TURSO_DATABASE_URL: '', TURSO_AUTH_TOKEN: '' },
  });
  try {
    const denied = run('');
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /SQLITE_PERSISTENCE_UNVERIFIED/);
    assert.equal(fs.existsSync(file), false);
    const allowed = run(directory);
    assert.equal(allowed.status, 0, allowed.stderr);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('turso targets require explicit --force', () => {
  assert.equal(shouldProceed({ mode: 'turso' }, { force: true }), true);
  assert.equal(shouldProceed({ mode: 'turso' }, { force: false }), false);
  assert.equal(shouldProceed({ mode: 'turso' }, {}), false);
  assert.equal(shouldProceed({ mode: 'local', replicaTurso: true }, { force: false }), false);
  assert.equal(shouldProceed({ mode: 'local', replicaTurso: true }, { force: true }), true);
  assert.equal(shouldProceed(null, {}), true);
  assert.equal(shouldProceed(undefined, { force: false }), true);
});

test('refused remote ingestion logs a logical target without its endpoint or credential', () => {
  const host = 'private-fixture.invalid';
  const token = 'fixture-secret-for-log-guard';
  const result = spawnSync(process.execPath, ['src/scripts/ingest.js'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test', DB_MODE: 'turso', TURSO_DATABASE_URL: `libsql://${host}`, TURSO_AUTH_TOKEN: token },
  });
  assert.equal(result.status, 2, 'the remote-write guard refuses before opening the database');
  const output = result.stdout + result.stderr;
  assert.match(output, /Database backend: turso/);
  assert.ok(!output.includes(host));
  assert.ok(!output.includes(token));
});

test('administrative snapshot and verification commands work on a disposable file', async () => {
  const { createClient } = await import('@libsql/client');
  const { initDatabase } = await import('../src/db/index.js');
  const { pathToFileURL } = await import('node:url');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wdi-operation-fixture-'));
  const file = path.join(directory, 'data.db'), snapshotFile = path.join(directory, 'snapshot.db');
  const db = createClient({url:pathToFileURL(file).href});
  const run = (script,args=[]) => spawnSync(process.execPath,[`src/scripts/${script}.js`,...args],{
    cwd:new URL('../',import.meta.url),encoding:'utf8',env:{...process.env,NODE_ENV:'test',DB_MODE:'local',DATABASE_FILE:file,
      TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:'',SQLITE_PERSISTENT_DIRECTORY:''},
  });
  try {
    await initDatabase(db,{localFile:true});
    const result=run('verifyDatabases');
    assert.equal(result.status,0,result.stderr);
    const report=JSON.parse(result.stdout);
    assert.equal(report.stores.sqlite.available,true);
    assert.equal(report.stores.turso.configured,false);
    const backup=run('snapshotDatabase',['--out',snapshotFile]);
    assert.equal(backup.status,0,backup.stderr);
    assert.ok(fs.existsSync(snapshotFile));
    assert.equal(run('snapshotDatabase',['--out',snapshotFile]).status,1);
    const snap=createClient({url:pathToFileURL(snapshotFile).href});
    try {assert.equal((await snap.execute('PRAGMA quick_check(1)')).rows[0][0],'ok');}finally{snap.close();}
  } finally {
    db.close();
    for(const filename of [file,snapshotFile]) for(const suffix of ['', '-wal','-shm','-journal']) try{fs.rmSync(filename+suffix,{force:true});}catch{}
    try{fs.rmdirSync(directory);}catch{}
  }
});

test('production ignores test-only timing and retry overrides', async () => {
  const env={...process.env,NODE_ENV:'production',WB_REFRESH_RETRY_DISABLED:'1',WB_REFRESH_RETRY_DELAYS_MS:'1',
    WB_REFRESH_TRANSPORT_RETRY_DELAYS_MS:'off',WB_READ_RETRY_DELAY_MS:'1',TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:''};
  const source=`import {refreshRetryDelays,refreshTransportRetryDelays} from './src/wb/ingest.js';
    import {readRetryDelayMs} from './src/db/driver.js';
    console.log(JSON.stringify([refreshRetryDelays(),refreshTransportRetryDelays(),readRetryDelayMs()]));`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',source],{cwd:new URL('../',import.meta.url),encoding:'utf8',env});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),[[300000,900000,1800000,3600000],[5000,15000],1000]);
});

test('HTTP refresh command reports success, incomplete synchronization and contention accurately', async () => {
  let status=200, payload={status:'success',runId:1,rowsUpserted:0};
  let requestCount=0;
  const server=createServer((req,res)=>{
    requestCount++;
    assert.equal(req.method,'POST');
    assert.equal(req.url,'/api/data/refresh');
    assert.equal(req.headers.authorization,'Bearer fixture-admin');
    req.resume();res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(payload));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const run=()=>new Promise(resolve=>execFile(process.execPath,['src/scripts/refreshViaHttp.js','--url',`http://127.0.0.1:${server.address().port}`],{
    cwd:new URL('../',import.meta.url),env:{...process.env,NODE_ENV:'test',REFRESH_ADMIN_TOKEN:'fixture-admin',TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:''},
    timeout:10000,encoding:'utf8',
  },(error,stdout,stderr)=>resolve({status:error?.code??0,stdout,stderr})));
  try {
    assert.equal((await run()).status,0);
    payload={status:'success',runId:2,synchronization:{targets:[{id:'sqlite',state:'current'},{id:'turso',state:'failed'}]}};
    assert.equal((await run()).status,1);
    status=409;payload={error:{code:'REFRESH_IN_PROGRESS'}};
    assert.equal((await run()).status,2);
    assert.equal(requestCount,3);
  } finally {await new Promise(resolve=>server.close(resolve));}
});
