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
import { spawnSync } from 'node:child_process';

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
