import './isolation.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { compareCacheKey } from '../src/services/compareCache.js';
import { createMemoryDb } from '../src/db/index.js';
import * as repo from '../src/db/repository.js';
import { METRICS } from '../src/config.js';
import { buildCompareResponse } from '../src/services/entityCompare.js';

test('Compare cache distinguishes metric, basis and analysis independently', () => {
  const request = {
    contentVersion: 'v1',
    signature: { rows: 2, minVintage: '2026', maxVintage: '2026' },
    metricKey: 'current_account',
    basis: 'ca_annual_gdp',
    operation: 'level',
    mode: 'observed',
    entityA: 'country:IND',
    entityB: 'country:USA',
    yearA: 2024,
  };
  const key = compareCacheKey(request);
  assert.notEqual(key, compareCacheKey({ ...request, basis: 'ca_cumulative_share' }));
  assert.notEqual(key, compareCacheKey({ ...request, operation: 'absolute_change' }));
  assert.notEqual(key, compareCacheKey({ ...request, metricKey: 'remittances_received' }));
});

test('Compare cache keys preserve label boundaries', () => {
  const base = { contentVersion: '1', metricKey: 'total_current' };
  assert.notEqual(
    compareCacheKey({ ...base, labelA: 'A|lb:B', labelB: 'C' }),
    compareCacheKey({ ...base, labelA: 'A', labelB: 'B|lb:C' }),
  );
});

test('Compare reads ranking and selected entity results from one publication snapshot', { timeout: 15000 }, async () => {
  const db = await createMemoryDb();
  let previous;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    await repo.upsertCountries(db, [
      { id: 'IND', iso3: 'IND', iso2: 'IN', name: 'India', isAggregate: false },
      { id: 'USA', iso3: 'USA', iso2: 'US', name: 'United States', isAggregate: false },
    ]);
    await repo.upsertIndicator(db, { ...METRICS.total_current, source: 'World Development Indicators' });
    const { id: indicatorId } = await repo.getIndicatorByMetricKey(db, 'total_current');
    await repo.upsertObservations(db, [
      { countryId: 'IND', indicatorId, year: 2024, value: 100 },
      { countryId: 'IND', indicatorId, year: 2025, value: 150 },
      { countryId: 'USA', indicatorId, year: 2024, value: 200 },
      { countryId: 'USA', indicatorId, year: 2025, value: 300 },
    ]);
    await repo.upsertDatasetStateInner(db, { ...await repo.computeDatasetState(db), contentVersion: 1 });
    const transaction = db.transaction.bind(db);
    let started;
    const paused = new Promise(resolve => { started = resolve; });
    let pauseOnce = true;
    db.transaction = async mode => {
      const tx = await transaction(mode);
      if (mode === 'read' && pauseOnce) {
        pauseOnce = false;
        const execute = tx.execute.bind(tx);
        tx.execute = async statement => {
          if (statement.sql?.includes('o.country_id IN')) {
            started();
            await gate;
          }
          return execute(statement);
        };
      }
      return tx;
    };
    const request = { entityA: 'country:IND', entityB: 'country:USA', metricKey: 'total_current',
      operation: 'percent_change', yearA: 2024, yearB: 2025 };
    previous = buildCompareResponse(db, request);
    await Promise.race([paused, previous.then(() => { throw new Error('Comparison completed before the snapshot probe'); })]);
    await repo.upsertObservation(db, { countryId: 'IND', indicatorId, year: 2025, value: 300 });
    await repo.upsertDatasetStateInner(db, { ...await repo.computeDatasetState(db), contentVersion: 2 });
    const current = await buildCompareResponse(db, request);
    release();
    const old = await previous;
    assert.equal(old.results.comparison.a.value, 50);
    assert.equal(old.results.comparison.intervalResults[0].annual.at(-1).a, 50);
    assert.equal(current.results.comparison.a.value, 200);
    assert.equal(current.results.comparison.intervalResults[0].annual.at(-1).a, 200);
    assert.equal((await buildCompareResponse(db, request)).results.comparison.a.value, 200);
  } finally {
    release();
    await previous?.catch(() => {});
    db.close();
  }
});
