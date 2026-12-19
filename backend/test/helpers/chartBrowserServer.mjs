import { createServer } from 'node:http';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { createClient } from '@libsql/client';
import { createMemoryTestDb } from './testDb.js';
import { snapshot } from '../fixtures/snapshot.js';

// No developer environment, database or upstream services are used by this runner.
process.env.NODE_ENV = 'test';
delete process.env.API_PROXY_SECRET;
delete process.env.VITE_API_BASE_URL;
await import('../isolation.js');

const { createApp } = await import('../../src/server.js');
const { METRICS } = await import('../../src/config.js');
const { observeDatabase } = await import('../../src/db/metrics.js');
const frontend = fileURLToPath(new URL('../../../frontend/', import.meta.url));
const { build } = await import('../../../frontend/node_modules/vite/dist/node/index.js');
const { default: react } = await import('../../../frontend/node_modules/@vitejs/plugin-react/dist/index.js');
const snapshotArgument = process.argv[2];
const workingDir = await mkdtemp(join(tmpdir(), 'wdi-chart-browser-'));
const outDir = join(workingDir, 'site');
let db;
if (snapshotArgument) {
  // Always open a separately copied, explicitly supplied SQLite backup.
  const file = join(workingDir, 'snapshot.db');
  await copyFile(snapshotArgument, file);
  db = createClient({ url: pathToFileURL(file).href });
} else {
const fixture = await createMemoryTestDb();
db = fixture.db;
const { repository } = fixture;
const economies = snapshot.countryMetadata.rows.filter(row => row.region?.id && row.region.id !== 'NA')
  .filter(row => /^[A-Z]{3}$/.test(row.id)).slice(0, 48);
for (const iso3 of ['IND', 'USA']) {
  if (!economies.some(row => row.id === iso3)) economies.push(snapshot.countryMetadata.rows.find(row => row.id === iso3));
}
await repository.upsertCountries(db, economies.map(row => ({
  id: row.id, iso3: row.id, iso2: row.iso2Code, name: row.name, region: row.region.value, isAggregate: false,
})));
for (const metricKey of ['nominal_current', 'nominal_constant', 'total_current', 'total_constant']) {
  await repository.upsertIndicator(db, { ...METRICS[metricKey], source: 'World Development Indicators' });
  const indicator = await repository.getIndicatorByMetricKey(db, metricKey);
  const observations = economies.flatMap(({ id }, index) => Array.from({ length: 66 }, (_, offset) => {
    const year = 1960 + offset;
    if (id === 'IND' && year === 2000) return null;
    const value = id === 'IND' && year === 2006 ? 90000 :
      id === 'IND' && (year === 2007 || year === 2008) ? 500 : (index + 4) * (25 + offset * 3 + ((offset + index) % 7)) / 2;
    return { countryId: id, indicatorId: indicator.id, year, value, valueRaw: String(value), wbLastUpdated: '2026-01-01' };
  }).filter(Boolean));
  await repository.upsertObservations(db, observations);
}
await repository.upsertDatasetStateInner(db, { ...await repository.computeDatasetState(db), contentVersion: 1 });
}

const observed = observeDatabase(db);
const app = createApp({ db: observed.db, autoRefresh: false });
await build({ root: frontend, configFile: false, envDir: false, plugins: [react()],
  logLevel: 'error', build: { outDir, emptyOutDir: true } });
const assets = express();
assets.use(express.static(outDir));
assets.get(/\/$/, (_req, res) => res.sendFile(join(outDir, 'index.html')));
const { publicationResource, respondPublication } = await import('../../../frontend/server/publication.js');
const catalog = JSON.parse(await readFile(join(frontend, 'data-catalog.json'), 'utf8'));
const server = createServer((req, res) => {
  if (req.url === '/__chart_test/database') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(observed.snapshot()));
  } else if (req.url.startsWith('/api/')) {
    // The matrix shares one loopback client. Rate limiting has its own suite.
    req.readBudgetCounted = true;
    app(req, res);
  }
  else {
    const resource = publicationResource(new URL(req.url, 'http://localhost').pathname);
    if (resource) {
      respondPublication(req, res, { resource, backend: `http://127.0.0.1:${server.address().port}`,
        catalog, template: () => readFile(join(outDir, 'index.html'), 'utf8') })
        .catch(() => { res.statusCode = 500; res.end('Fixture documentation error'); });
    } else assets(req, res);
  }
});
server.listen(0, '127.0.0.1', () => console.log(`CHART_TEST_URL=http://127.0.0.1:${server.address().port}`));

process.stdin.resume();
process.stdin.on('end', async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  try { await rm(workingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch (error) {
    // Windows may briefly retain a native SQLite file handle after close.
    if (!['EBUSY', 'EPERM'].includes(error.code)) throw error;
  }
});
