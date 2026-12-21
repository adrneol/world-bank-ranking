/** Update 012 (F01/F03/F06) — spawned-process boot bounds.
 *
 * Reproduces the Update 011 blackhole condition against a real child server:
 * a Turso endpoint that accepts connections and never responds must degrade
 * within DB_INIT_TIMEOUT_MS instead of wedging readiness forever. Refused
 * connections keep the fast degraded path; a healthy file-backed primary
 * still boots ready promptly, and with the ephemeral peer enabled the peer
 * file is NOT created by the boot path (deferred to maintenance, F06).
 * No real Turso/WB endpoint is contacted.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const cwd = new URL('../', import.meta.url);
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wdi-bootbound-'));

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

async function startBlackhole() {
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    // Accept and never respond: the Update 011 hang condition.
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

function baseEnv(overrides = {}) {
  return {
    ...process.env,
    NODE_ENV: 'production',
    NODE_TEST_CONTEXT: 'child-bootbound',
    TURSO_AUTH_TOKEN: 'probe-token',
    REFRESH_ADMIN_TOKEN: 'fixture-admin',
    CORS_ORIGINS: 'http://localhost',
    API_PROXY_SECRET: '',
    PUBLIC_READ_API_ENABLED: '0',
    DB_INIT_TIMEOUT_MS: '4000',
    ALLOW_LOCAL_DB_FALLBACK: 'false',
    WB_AUTO_REFRESH_ON_STALE: '1',
    WB_AUTO_INGEST_ON_EMPTY: '0',
    WORLD_BANK_API_BASE_URL: 'http://127.0.0.1:9/v2',
    GEO_PROVIDER_URL: 'http://127.0.0.1:9/{ip}',
    DATABASE_FILE: path.join(directory, 'peer.db'),
    SQLITE_PERSISTENT_DIRECTORY: '',
    ALLOW_EPHEMERAL_SQLITE_FALLBACK: 'false',
    ...overrides,
  };
}

async function spawnServer(envOverrides, { readyTimeoutMs = 30000 } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd,
    env: baseEnv({ PORT: String(port), ...envOverrides }),
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c; });
  child.stderr.on('data', (c) => { logs += c; });
  const base = `http://127.0.0.1:${port}`;
  const startedAt = Date.now();
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit').catch(() => {});
    }
  };
  async function waitHealth(predicate) {
    const deadline = Date.now() + readyTimeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      assert.equal(child.exitCode, null, `server exited early:\n${logs}`);
      try {
        const res = await fetch(base + '/api/health', { signal: AbortSignal.timeout(3000) });
        last = await res.json().catch(() => null);
        if (last && predicate(last)) return { health: last, elapsedMs: Date.now() - startedAt };
      } catch { /* not listening yet */ }
      await delay(150);
    }
    assert.fail(`health predicate not met in ${readyTimeoutMs}ms; last=${JSON.stringify(last)}\n${logs}`);
  }
  return { base, stop, waitHealth, logs: () => logs };
}

test('blackholed Turso degrades within the init deadline instead of hanging starting (F01)', async () => {
  const blackhole = await startBlackhole();
  const server = await spawnServer({
    DB_MODE: 'turso',
    TURSO_DATABASE_URL: `http://127.0.0.1:${blackhole.port}`,
  });
  try {
    const { health, elapsedMs } = await server.waitHealth((h) => h.ready === true);
    assert.equal(health.state, 'degraded', 'bounded init falls through to degraded, not eternal starting');
    assert.ok(elapsedMs < 20000, `degraded ready within bound (was ${elapsedMs}ms; deadline 4000ms)`);
    assert.match(server.logs(), /Serving DEGRADED/);
    assert.match(server.logs(), /Database status: degraded/);
  } finally {
    await server.stop();
    await blackhole.close();
  }
});

test('refused Turso still degrades promptly (F01 regression guard)', async () => {
  const closedPort = await freePort();
  const server = await spawnServer({
    DB_MODE: 'turso',
    TURSO_DATABASE_URL: `http://127.0.0.1:${closedPort}`,
  });
  try {
    const { health, elapsedMs } = await server.waitHealth((h) => h.ready === true);
    assert.equal(health.state, 'degraded');
    assert.ok(elapsedMs < 15000, `refused boot degraded in ${elapsedMs}ms`);
  } finally {
    await server.stop();
  }
});

test('healthy file-backed primary boots ready promptly under the deadline', async () => {
  const server = await spawnServer({
    DB_MODE: 'turso',
    TURSO_DATABASE_URL: pathToFileURL(path.join(directory, 'primary.db')).href,
    TURSO_AUTH_TOKEN: '',
  });
  try {
    const { health, elapsedMs } = await server.waitHealth((h) => h.ready === true);
    assert.equal(health.state, 'ready');
    assert.ok(elapsedMs < 20000, `healthy boot in ${elapsedMs}ms`);
    const years = await fetch(server.base + '/api/years?readOnly=1');
    assert.equal(years.status, 200);
  } finally {
    await server.stop();
  }
});

test('DB_INIT_TIMEOUT_MS parses with a 30000 default and fail-fast validation', () => {
  const script = `import config from './src/config.js'; console.log(config.dbInitTimeoutMs);`;
  const runCfg = (overrides) => spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, NODE_ENV: 'test', DB_INIT_TIMEOUT_MS: undefined, ...overrides },
  });
  const dflt = runCfg({});
  assert.equal(dflt.status, 0, dflt.stderr);
  assert.equal(dflt.stdout.trim(), '30000');
  const custom = runCfg({ DB_INIT_TIMEOUT_MS: '45000' });
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(custom.stdout.trim(), '45000');
  for (const bad of ['0', '-5', 'abc']) {
    const invalid = runCfg({ DB_INIT_TIMEOUT_MS: bad });
    assert.notEqual(invalid.status, 0, `${bad} must fail fast`);
    assert.match(invalid.stderr, /DB_INIT_TIMEOUT_MS/);
  }
});

test('ephemeral peer is not created by the boot path when serving Turso is fresh (F06)', async () => {
  const peerFile = path.join(directory, 'eph-peer.db');
  const server = await spawnServer({
    DB_MODE: 'turso',
    TURSO_DATABASE_URL: pathToFileURL(path.join(directory, 'primary2.db')).href,
    TURSO_AUTH_TOKEN: '',
    ALLOW_EPHEMERAL_SQLITE_FALLBACK: 'true',
    DATABASE_FILE: peerFile,
  });
  try {
    const { health } = await server.waitHealth((h) => h.ready === true);
    assert.equal(health.state, 'ready');
    // Give any (incorrect) boot-path peer open a chance to appear, then check:
    // deferred peer discovery means the file must not exist yet.
    await delay(400);
    assert.equal(fs.existsSync(peerFile), false, 'boot must not initialize/rebuild the ephemeral peer');
  } finally {
    await server.stop();
  }
});
