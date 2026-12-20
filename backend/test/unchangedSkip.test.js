/**
 * PHASE 6C O10 — SAFE UNCHANGED-INDICATOR SKIPPING.
 *
 * Proves, against the stub World Bank API only:
 *   1. isIndicatorPayloadUnchanged() is exact: any doubt means PROCESS.
 *   2. An identical second refresh still SUCCEEDS, renews lastSuccessAt
 *      (24h TTL restarts), writes ZERO observation rows, and leaves the
 *      dataset digest identical.
 *   3. One changed value forces that indicator's rewrite (no false skip).
 *   4. A World Bank-dropped row is deleted, never skipped (no false skip).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { startStubWorldBank, useStubBaseUrl } from './helpers/stubWorldBank.js';
import { canonicalDatasetDigest } from './helpers/equivalence.js';

process.env.WB_RETRY_BASE_MS = '20';

let rowsTransform = null;
let stub = null;

test.before(async () => {
  stub = await startStubWorldBank({
    seriesRowsFor: (metricKey, baseRows) =>
      rowsTransform ? rowsTransform(metricKey, baseRows) : baseRows,
  });
  useStubBaseUrl(stub.baseUrl);
});

test.after(async () => {
  await stub?.close();
  stub = null;
});

async function seedFullDb() {
  const { createMemoryDb } = await import('../src/db/index.js');
  const repository = await import('../src/db/repository.js');
  const { refreshData } = await import('../src/wb/ingest.js');
  stub.reset();
  rowsTransform = null;
  const db = await createMemoryDb();
  const summary = await refreshData({ db, startYear: 2024, endYear: 2025, trigger: 'test-seed' });
  assert.equal(summary.status, 'success');
  return { db, repository, seedSummary: summary };
}

// ---------------------------------------------------------------------------
// 1. Pure proof-function semantics: doubt means PROCESS (false).
// ---------------------------------------------------------------------------

test('O10 proof is exact: doubt means process', async () => {
  const { isIndicatorPayloadUnchanged } = await import('../src/wb/ingest.js');
  const stored = [
    { countryId: 'IND', year: 2024, value: 100, valueRaw: '100' },
    { countryId: 'USA', year: 2024, value: 200.5, valueRaw: '200.5' },
  ];
  const same = [
    { countryId: 'USA', year: 2024, value: 200.5, valueRaw: '200.5' },
    { countryId: 'IND', year: 2024, value: 100, valueRaw: '100' },
  ];
  assert.equal(isIndicatorPayloadUnchanged(stored, same), true, 'order-insensitive exact match skips');

  assert.equal(
    isIndicatorPayloadUnchanged(stored, [{ ...same[0], value: 200.6 }, same[1]]),
    false,
    'changed value processes',
  );
  assert.equal(
    isIndicatorPayloadUnchanged(stored, [{ ...same[0], valueRaw: '200.50' }, same[1]]),
    false,
    'changed raw string processes (no numeric coercion)',
  );
  assert.equal(isIndicatorPayloadUnchanged(stored, [same[0]]), false, 'dropped row processes');
  assert.equal(
    isIndicatorPayloadUnchanged(stored, [...same, { countryId: 'CHN', year: 2024, value: 1, valueRaw: '1' }]),
    false,
    'added row processes',
  );
  assert.equal(isIndicatorPayloadUnchanged([], same), false, 'first ingest processes');
  assert.equal(isIndicatorPayloadUnchanged(stored, []), false, 'emptied payload processes');
  assert.equal(isIndicatorPayloadUnchanged(null, same), false, 'non-array processes');
  assert.equal(
    isIndicatorPayloadUnchanged([stored[0], stored[0]], [stored[0]]),
    false,
    'stored duplicates process (count mismatch)',
  );
});

// ---------------------------------------------------------------------------
// 2. Identical refresh: success, freshness renews, zero observation writes.
// ---------------------------------------------------------------------------

test('identical refresh succeeds with zero observation writes and renewed freshness', async () => {
  const { db, repository, seedSummary } = await seedFullDb();
  const { refreshData } = await import('../src/wb/ingest.js');
  try {
    stub.reset();
    rowsTransform = null;
    const digestBefore = await canonicalDatasetDigest(db);
    const lastSuccessBefore = await repository.getLastSuccessfulFetchTime(db);
    assert.ok(lastSuccessBefore, 'seed success exists');

    const summary = await refreshData({ db, startYear: 2024, endYear: 2025, trigger: 'test-unchanged' });

    assert.equal(summary.status, 'success');
    assert.equal(summary.rowsUpserted, 0, 'zero observation rows rewritten');
    assert.equal(summary.rowsSkippedUnchanged, seedSummary.rowsUpserted, 'every staged row proven unchanged');
    assert.ok(
      summary.perIndicator.every((r) => r.skippedUnchanged === true),
      'all 20 indicators skipped',
    );

    // Freshness renews: the success run advances lastSuccessAt (24h TTL restarts).
    const lastSuccessAfter = await repository.getLastSuccessfulFetchTime(db);
    assert.ok(lastSuccessAfter >= lastSuccessBefore, 'lastSuccessAt renewed');
    const latest = await repository.getLatestFetchRun(db, { status: 'success' });
    assert.equal(latest.id, summary.runId);
    assert.equal(Number(latest.rows_skipped_unchanged), seedSummary.rowsUpserted);

    // Dataset tables byte-identical (observations, countries, indicators).
    const digestAfter = await canonicalDatasetDigest(db);
    assert.equal(digestAfter.tables.observations, digestBefore.tables.observations);
    assert.equal(digestAfter.tables.countries, digestBefore.tables.countries);
    assert.equal(digestAfter.tables.indicators, digestBefore.tables.indicators);
    assert.equal(digestAfter.counts.observations, digestBefore.counts.observations);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 3. One changed value: that indicator rewrites, the rest skip.
// ---------------------------------------------------------------------------

test('one revised observation writes exactly one economic row', async () => {
  const { db, repository } = await seedFullDb();
  const { refreshData } = await import('../src/wb/ingest.js');
  const { buildCompareResponse } = await import('../src/services/entityCompare.js');
  const { buildFullRanking } = await import('../src/services/fullRanking.js');
  const { buildIndiaYearlyRows } = await import('../src/services/indiaYearly.js');
  const { buildFocusHistory } = await import('../src/services/focusHistory.js');
  try {
    const metricKey='total_current';
    const beforeRows=(await db.execute(`SELECT o.country_id AS iso,o.year,o.value FROM observations o JOIN indicators i ON i.id=o.indicator_id WHERE i.metric_key='total_current' AND o.country_id IN ('IND','USA') AND o.year IN (2024,2025)`)).rows;
    const value=(iso,year)=>beforeRows.find(row=>row.iso===iso&&row.year===year)?.value;
    assert.ok(Number.isFinite(value('IND',2025)) && value('IND',2024)>0 && Number.isFinite(value('USA',2025)));
    const maximum=(await db.execute(`SELECT MAX(o.value) AS maximum FROM observations o JOIN indicators i ON i.id=o.indicator_id JOIN countries c ON c.id=o.country_id WHERE i.metric_key='total_current' AND o.year=2025 AND c.is_aggregate=0`)).rows[0].maximum;
    const revisedValue=maximum+Math.max(1,Math.abs(maximum));
    const request={metricKey,entityA:'group:IND,USA',entityB:'country:BRA',yearA:2024,yearB:2025,operation:'level'};
    const beforeCompare=await buildCompareResponse(db,request);
    assert.equal(beforeCompare.results.comparison.intervalResults.at(-1).a.end.value,value('IND',2025)+value('USA',2025));
    assert.equal(beforeCompare.results.a.series.points.find(point=>point.year===2025).value,value('IND',2025)+value('USA',2025));
    stub.reset();
    rowsTransform = (metricKey, baseRows) => {
      if (metricKey !== 'total_current') return baseRows;
      return baseRows.map((row) => {
        if (row.countryiso3code==='IND' && Number(row.date)===2025) return {...row,value:revisedValue};
        return row;
      });
    };
    const before = await repository.countObservations(db);
    const { observeDatabase } = await import('../src/db/metrics.js');
    const measured = observeDatabase(db);
    const summary = await refreshData({ db: measured.db, startYear: 2024, endYear: 2025, trigger: 'test-changed' });

    assert.equal(summary.status, 'success');
    assert.equal(summary.rowsUpserted, 1, 'only the revised observation is written');
    assert.equal(summary.rowsSkippedUnchanged, before - 1, 'all remaining observations are retained');
    assert.equal(measured.snapshot().observationRowsAffected, 1);
    console.log(JSON.stringify({ scenario:'one revision', inserted:0, revised:1, retained:summary.rowsSkippedUnchanged, ...measured.snapshot() }));
    const changed = summary.perIndicator.find((r) => r.metricKey === metricKey);
    assert.equal(changed.skippedUnchanged, undefined, 'changed indicator not flagged skipped');
    assert.equal(await repository.countObservations(db), before, 'no rows added or lost');
    const ranking=await buildFullRanking(db,{metricKey,year:2025,focusIso3:'IND'});
    assert.equal(ranking.focus.rank,1);
    assert.equal(ranking.focus.rawValue,revisedValue);
    const yearly=await buildIndiaYearlyRows(db,{metricKeys:[metricKey],startYear:2025,endYear:2025,focusIso3:'IND'});
    const expectedGrowth=(revisedValue/value('IND',2024)-1)*100;
    assert.equal(yearly.rows[0][metricKey].indiaRank,1);
    assert.equal(yearly.rows[0][metricKey].indiaYoY,expectedGrowth);
    const history=await buildFocusHistory(db,{country:'IND',series:[metricKey],startYear:2025,endYear:2025,includeGrowth:true});
    assert.equal(history.series.find(item=>!item.derived).points[0].value,revisedValue);
    assert.equal(history.series.find(item=>item.derived).points[0].value,expectedGrowth);
    const comparison=await buildCompareResponse(db,request);
    assert.equal(comparison.cached,false,'publication invalidates the prior cached result');
    assert.equal(comparison.results.comparison.intervalResults.at(-1).a.end.value,revisedValue+value('USA',2025));
    assert.equal(comparison.results.a.series.points.find(point=>point.year===2025).value,revisedValue+value('USA',2025));
  } finally {
    rowsTransform = null;
    db.close();
  }
});

test('one newly available observation inserts exactly one economic row', async () => {
  const { db, repository } = await seedFullDb();
  const { refreshData } = await import('../src/wb/ingest.js');
  const { observeDatabase } = await import('../src/db/metrics.js');
  try {
    const ids = new Set((await db.execute('SELECT id FROM countries WHERE is_aggregate=0')).rows.map(row=>row.id));
    let inserted = false;
    stub.reset();
    rowsTransform = (metricKey, baseRows) => metricKey !== 'nominal_current' ? baseRows : baseRows.map(row => {
      if (!inserted && row.value == null && ids.has(row.countryiso3code)) {
        inserted = true;
        return { ...row, value: 7.25 };
      }
      return row;
    });
    const before=await repository.countObservations(db);
    const measured=observeDatabase(db);
    const summary=await refreshData({db:measured.db,startYear:2024,endYear:2025,trigger:'test-new-observation'});
    assert.equal(summary.status,'success');
    assert.equal(inserted,true);
    assert.equal(summary.rowsUpserted,1);
    assert.equal(summary.rowsSkippedUnchanged,before);
    assert.equal(await repository.countObservations(db),before+1);
    assert.equal(measured.snapshot().observationRowsAffected,1);
    console.log(JSON.stringify({scenario:'one insertion',inserted:1,revised:0,retained:summary.rowsSkippedUnchanged,...measured.snapshot()}));
  } finally { rowsTransform=null; db.close(); }
});

// ---------------------------------------------------------------------------
// 4. World Bank drops a row: delete happens, skip refused.
// ---------------------------------------------------------------------------

test('a new vintage with one economic revision advances retained provenance without rewriting values', async () => {
  const {db,repository}=await seedFullDb();
  const {refreshData}=await import('../src/wb/ingest.js');
  const {observeDatabase}=await import('../src/db/metrics.js');
  try {
    const indicator=await repository.getIndicatorByMetricKey(db,'nominal_current');
    const query={sql:'SELECT country_id,year,value,value_raw,wb_last_updated,fetched_at FROM observations WHERE indicator_id=? ORDER BY country_id,year',args:[indicator.id]};
    const before=(await db.execute(query)).rows;
    const previous=new Map(before.map(row=>[`${row.country_id}:${row.year}`,row]));
    stub.reset();stub.setSeriesLastUpdated('2026-12-16');
    rowsTransform=(key,rows)=>key!=='nominal_current'?rows:rows.map(row=>row.countryiso3code==='IND'&&Number(row.date)===2025&&row.value!=null?{...row,value:Number(row.value)+17}:row);
    const observed=observeDatabase(db);
    const result=await refreshData({db:observed.db,startYear:2024,endYear:2025,indicators:['nominal_current'],trigger:'test-mixed-release'});
    assert.equal(result.status,'success');
    assert.equal(result.rowsUpserted,1);
    assert.equal(result.rowsSkippedUnchanged,before.length-1);
    assert.equal(result.timing.provenanceRowsUpdated,before.length-1);
    assert.equal(observed.snapshot().observationStatements,2);
    const after=(await db.execute(query)).rows;
    assert.equal(after.length,before.length);
    for(const row of after){
      const old=previous.get(`${row.country_id}:${row.year}`);
      assert.equal(row.wb_last_updated,'2026-12-16');
      if(row.country_id==='IND'&&row.year===2025) {assert.equal(row.value,old.value+17);assert.notEqual(row.fetched_at,old.fetched_at);}
      else {assert.equal(row.value,old.value);assert.equal(row.value_raw,old.value_raw);assert.equal(row.fetched_at,old.fetched_at);}
    }
  } finally {rowsTransform=null;stub.reset();db.close();}
});

test('dropped row is deleted, never skipped', async () => {
  const { db, repository } = await seedFullDb();
  const { refreshData } = await import('../src/wb/ingest.js');
  try {
    stub.reset();
    let dropped = 0;
    rowsTransform = (metricKey, baseRows) => {
      if (metricKey !== 'nominal_current') return baseRows;
      const kept = baseRows.filter((row) => {
        if (dropped === 0 && row.value !== null && row.value !== undefined) {
          dropped += 1;
          return false;
        }
        return true;
      });
      return kept;
    };
    const before = await repository.countObservations(db);
    assert.equal(dropped, 0);
    const summary = await refreshData({ db, startYear: 2024, endYear: 2025, trigger: 'test-dropped' });

    assert.equal(summary.status, 'success');
    assert.equal(dropped, 1, 'exactly one row dropped by the stub');
    const changed = summary.perIndicator.find((r) => r.metricKey === 'nominal_current');
    assert.equal(changed.skippedUnchanged, undefined, 'shrunk indicator not skipped');
    assert.equal(await repository.countObservations(db), before - 1, 'stale row removed');
  } finally {
    rowsTransform = null;
    db.close();
  }
});
