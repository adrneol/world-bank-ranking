/** Reconcile documented scenarios against an explicitly supplied immutable SQLite backup. */
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';

process.env.NODE_ENV = 'test';
await import('../isolation.js');
const { buildCompareResponse } = await import('../../src/services/entityCompare.js');
const { buildPricesMovement } = await import('../../src/services/pricesMovementService.js');
const { buildFxMovement } = await import('../../src/services/fxMovementService.js');
const { buildTradeMovement } = await import('../../src/services/tradeMovementService.js');
const { buildCapitalMovement } = await import('../../src/services/capitalMovementService.js');
const { buildExternalMovement } = await import('../../src/services/externalMovementService.js');
const { buildPopulationMovement } = await import('../../src/services/populationMovementService.js');
const { buildIndiaYearlyRows } = await import('../../src/services/indiaYearly.js');
const { buildFocusHistory } = await import('../../src/services/focusHistory.js');
const { buildFullRanking } = await import('../../src/services/fullRanking.js');
const { buildYoyVerification } = await import('../../src/services/yoyVerification.js');
const { buildLevelComparisonResponse } = await import('../../src/services/comparisonService.js');
const { observeDatabase } = await import('../../src/db/metrics.js');
const { METRICS } = await import('../../src/config.js');
const { basesForMetric: priceBases } = await import('../../src/domain/pricesMovement.js');
const { tradeBasesForMetric: tradeBases } = await import('../../src/domain/tradeMovement.js');
const { capitalBasesForMetric: capitalBases } = await import('../../src/domain/capitalMovement.js');
const { externalBasesForMetric: externalBases } = await import('../../src/domain/externalMovement.js');
const { fxBasesForMetric: fxBases } = await import('../../src/domain/fxMovement.js');
const { populationBasesForMetric: populationBases } = await import('../../src/domain/populationMovement.js');
const source = process.argv[2];
const baselineRoot = process.argv[3];
if (!source) throw new Error('Provide a consistent, disposable SQLite backup path.');
const directory = await mkdtemp(join(tmpdir(), 'wdi-refinement-audit-'));
const file = join(directory, 'snapshot.db');
await copyFile(source, file);
const db = createClient({ url: pathToFileURL(file).href });
const observed = observeDatabase(db);
const handle = observed.db;
const years = { yearA: 2004, yearMid: 2014, yearB: 2024, focusIso3: 'IND', annual: true };
const compareYears = { yearA: 2004, yearB: 2014, yearC: 2024 };
const equal = (a, b) => assert.ok(Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-12), `${a} != ${b}`);

try {
  const lookup = await db.execute(`SELECT i.metric_key AS metric, o.country_id AS iso, o.year, o.value FROM observations o
    JOIN indicators i ON i.id=o.indicator_id WHERE o.year BETWEEN 2004 AND 2024 AND o.country_id IN ('IND','RUS','USA')`);
  const values = new Map(lookup.rows.map(row => [`${row.metric}:${row.iso}:${row.year}`, row.value]));
  const nominal = values.get('nominal_current:IND:2024');
  const priorNominal = values.get('nominal_current:IND:2023');
  const rawRanking = await db.execute({sql:`SELECT COUNT(*) AS total,
    SUM(CASE WHEN o.value>? OR (o.value=? AND o.country_id<'IND') THEN 1 ELSE 0 END)+1 AS rank
    FROM observations o JOIN indicators i ON i.id=o.indicator_id JOIN countries c ON c.id=o.country_id
    WHERE i.metric_key='nominal_current' AND o.year=2024 AND c.is_aggregate=0`, args:[nominal,nominal]});
  const expectedRank = rawRanking.rows[0];
  const yearly = await buildIndiaYearlyRows(handle,{focusIso3:'IND',metricKeys:['nominal_current'],startYear:2024,endYear:2024});
  const dataCell = yearly.rows[0].nominal_current;
  const history = await buildFocusHistory(handle,{country:'IND',series:['nominal_current'],startYear:2024,endYear:2024,includeGrowth:true});
  const ranking = await buildFullRanking(handle,{metricKey:'nominal_current',year:2024,focusIso3:'IND'});
  const movement = await buildLevelComparisonResponse(handle,{metricKey:'nominal_current',yearA:2004,yearB:2024,focusIso3:'IND'});
  const yoy = await buildYoyVerification(handle,{metricKey:'nominal_current',year:2024,focusIso3:'IND'});
  const comparisonLevel = await buildCompareResponse(handle,{entityA:'country:IND',entityB:'country:RUS',metricKey:'nominal_current',basis:'nominal_current',operation:'level',yearA:2004,yearB:2024});
  assert.equal(dataCell.indiaValue,nominal);
  assert.equal(history.series.find(item=>!item.derived).points[0].value,nominal);
  assert.equal(ranking.focus.rawValue,nominal);
  assert.equal(ranking.focus.rank,expectedRank.rank);
  assert.equal(dataCell.indiaRank,expectedRank.rank);
  assert.equal(movement.focusMovement.fullRankB,expectedRank.rank);
  assert.equal(ranking.total,expectedRank.total);
  assert.equal(dataCell.total,expectedRank.total);
  assert.equal(movement.focusMovement.denominatorB,expectedRank.total);
  assert.equal(comparisonLevel.results.a.values['2024'].value,nominal);
  const expectedYoy=(nominal/priorNominal-1)*100;
  equal(dataCell.indiaYoY,expectedYoy);
  equal(history.series.find(item=>item.derived).points[0].value,expectedYoy);
  equal(yoy.focus.yoyPercent,expectedYoy);
  console.log(JSON.stringify({crossWorkspace:'Overview, Data, Rank, YoY, Movement, Compare and stored observation',year:2024,metric:'nominal_current',value:nominal,rank:expectedRank.rank,eligible:expectedRank.total,yoy:expectedYoy}));
  const sum = (key, iso, start, end) => {
    const numbers = Array.from({ length: end - start + 1 }, (_, i) => values.get(`${key}:${iso}:${start + i}`));
    return numbers.every(Number.isFinite) ? numbers.reduce((a, b) => a + b, 0) : null;
  };
  const ratio = (numerator, denominator, iso, start, end, factor = 100) => {
    const a = sum(numerator, iso, start, end), b = sum(denominator, iso, start, end);
    return a == null || b == null || b <= 0 ? null : a / b * factor;
  };
  const distribution = async (key, start, end, calculate) => {
    const rows = await db.execute({ sql: `SELECT o.country_id AS iso, o.year, o.value FROM observations o
      JOIN indicators i ON i.id=o.indicator_id JOIN countries c ON c.id=o.country_id
      WHERE i.metric_key=? AND c.is_aggregate=0 AND o.country_id<>'IND' AND o.year BETWEEN ? AND ?`, args: [key,start,end] });
    const byCountry = new Map();
    for (const row of rows.rows) {
      if (!byCountry.has(row.iso)) byCountry.set(row.iso,new Map());
      byCountry.get(row.iso).set(row.year,row.value);
    }
    return [...byCountry.values()].map(calculate).filter(Number.isFinite).sort((a,b)=>a-b);
  };
  const cases = [
    ['C02', 'fdi_inflows_pct_gdp', 'fdigdp_period_cumulative_share', (iso, s, e) => ratio('fdi_inflows','total_current',iso,s+1,e)],
    ['C03', 'current_account', 'ca_annual_gdp', (iso, _s, e) => ratio('current_account','total_current',iso,e,e)],
    ['C04', 'current_account', 'ca_average_gdp', (iso, s, e) => {
      const rates = Array.from({length:e-s}, (_, i) => ratio('current_account','total_current',iso,s+i+1,s+i+1));
      return rates.every(Number.isFinite) ? rates.reduce((a,b)=>a+b,0)/rates.length : null;
    }],
    ['C05', 'current_account', 'ca_cumulative_share', (iso, s, e) => ratio('current_account','total_current',iso,s+1,e)],
    ['C06', 'reserves_ex_gold', 'res_import_coverage', (iso, _s, e) => ratio('reserves_ex_gold','imports_current',iso,e,e,12)],
    ['C07', 'remittances_received', 'remit_cumulative_intensity', (iso, s, e) => ratio('remittances_received','total_current',iso,s+1,e)],
  ];
  for (const [issue, metricKey, basis, oracle] of cases) {
    const input = { ...compareYears, entityA: 'country:IND', entityB: 'country:RUS', metricKey, basis, operation: 'level' };
    observed.reset();
    const result = await buildCompareResponse(handle, { ...input, groupMode: 'observed' });
    const cold = observed.snapshot();
    const intervals = result.results.comparison.intervalResults;
    assert.ok(!result.results.comparison.trajectoryIssue, issue + ' annual endpoint mismatch');
    for (const item of intervals) for (const [slot, iso] of [['a','IND'], ['b','RUS']]) {
      const expected = oracle(iso, item.start, item.end);
      if (expected == null) assert.equal(item[slot].value, null);
      else equal(item[slot].value, expected);
    }
    observed.reset();
    const warm = await buildCompareResponse(handle, { ...input, groupMode: 'observed' });
    assert.equal(warm.cached, true);
    const warmCounts = observed.snapshot();
    assert.equal(warmCounts.observationRowsAffected, 0);
    const common = await buildCompareResponse(handle, { ...input, groupMode: 'like_for_like' });
    assert.ok(common.results.comparison.intervalResults.length);
    console.log(JSON.stringify({ issue, outcomes: intervals.map(item => [item.start,item.end,item.a.value,item.b.value]), cold, warm: warmCounts }));
  }
  const c = await buildCompareResponse(handle,{ ...compareYears, entityA:'country:IND', entityB:'country:RUS', metricKey:'current_account', basis:'current_account', operation:'period_total_growth' });
  const final = c.results.comparison.intervalResults.find(item => item.kind === 'period_total_growth') ?? c.results.comparison.intervalResults.at(-1);
  assert.equal(final.a.value, null);
  equal(final.b.value, (sum('current_account','RUS',2014,2023)/sum('current_account','RUS',2004,2013)-1)*100);
  assert.equal(final.gap.value, null);
  console.log(JSON.stringify({issue:'C08', a:final.a.value, b:final.b.value, reason:final.a.reason, gap:final.gap.value}));
  for (const [issue, build, metricKey, basis] of [
    ['M05',buildPricesMovement,'inflation_deflator','deflator_annual'],
    ['M06',buildPricesMovement,'inflation_deflator','deflator_average'],
    ['M07',buildPricesMovement,'inflation_deflator','deflator_cumulative'],
    ['M08',buildTradeMovement,'exports_current','exp_period_total'],
    ['M09',buildFxMovement,'fx_official','fx_period_change'],
    ['M10',buildExternalMovement,'remittances_received','remit_period_cumulative'],
  ]) {
    const result = await build(handle,{...years, metricKey, basis});
    assert.equal(result.available,true);
    const summary=result.observed.map(item=>({label:item.period??item.year,focus:item.focus?.value,benchmark:item.focus?.benchmark,peers:item.focus?.benchmarkPeerCount}));
    if (issue === 'M09') {
      const peers = await distribution('fx_official',2004,2014,map => map.get(2004)>0 && Number.isFinite(map.get(2014)) ? (map.get(2014)/map.get(2004)-1)*100 : null);
      const center = Math.floor(peers.length/2);
      equal(summary[0].benchmark,peers.length%2 ? peers[center] : (peers[center-1]+peers[center])/2);
      assert.equal(summary[0].peers,peers.length);
    }
    if (issue === 'M06') {
      const peers = await distribution('inflation_deflator',2015,2024,map => map.size===10 ? [...map.values()].reduce((a,b)=>a+b,0)/10 : null);
      equal(summary[1].benchmark,peers.reduce((a,b)=>a+b,0)/peers.length);
      assert.equal(summary[1].peers,peers.length);
    }
    if (issue === 'M08') equal(summary[0].focus,sum('exports_current','IND',2004,2014));
    if (result.kind === 'period') {
      equal(result.annualSeries.observed.at(-1).value,summary.at(-1).focus);
      equal(result.annualSeries.observed.at(-1).benchmark,summary.at(-1).benchmark);
    }
    console.log(JSON.stringify({issue,summary,points:result.annualSeries?.observed.length}));
  }
  // All specialist registered Movement methods must preserve their selected
  // result and cohort when annual inspection is requested.
  const families = [[priceBases,buildPricesMovement,'pricesMovementService'],[tradeBases,buildTradeMovement,'tradeMovementService'],
    [capitalBases,buildCapitalMovement,'capitalMovementService'],[externalBases,buildExternalMovement,'externalMovementService'],
    [fxBases,buildFxMovement,'fxMovementService'],[populationBases,buildPopulationMovement,'populationMovementService']];
  const numericSections = list => list?.map(section => ({period:section.period,year:section.year,eligibleCount:section.eligibleCount,
    focus:section.focus ? {value:section.focus.value,rank:section.focus.rank,denominator:section.focus.denominator,benchmark:section.focus.benchmark,peerCount:section.focus.benchmarkPeerCount} : null,
    ranking:section.ranking?.map(row=>[row.iso3,row.value,row.rank]).sort(([a],[b])=>a.localeCompare(b)) }));
  let tested = 0;
  for (const [bases,build,moduleName] of families) {
    const baselineBuild = baselineRoot ? (await import(pathToFileURL(join(baselineRoot,'backend/src/services',moduleName+'.js')).href))[build.name] : null;
    for (const metricKey of Object.keys(METRICS)) for (const basis of bases(metricKey)) {
    const input = {...years,metricKey,basis};
    observed.reset();
    const beforeStarted=performance.now();
    const original = await build(handle,{...input,annual:false});
    const beforeMetrics={...observed.snapshot(),elapsedMs:performance.now()-beforeStarted,responseBytes:Buffer.byteLength(JSON.stringify(original))};
    observed.reset();
    const chartStarted=performance.now();
    const chart = await build(handle,input);
    const chartMetrics={...observed.snapshot(),elapsedMs:performance.now()-chartStarted,responseBytes:Buffer.byteLength(JSON.stringify(chart))};
    assert.equal(chartMetrics.observationRowsAffected,0);
    assert.equal(chart.available,original.available,`${metricKey}/${basis}`);
    assert.deepEqual(chart.observed,original.observed,`${metricKey}/${basis} observed results`);
    assert.deepEqual(chart.likeForLike,original.likeForLike,`${metricKey}/${basis} common results`);
    if (baselineBuild) {
      const baseline=await baselineBuild(handle,{...input,annual:false});
      assert.deepEqual(numericSections(chart.observed),numericSections(baseline.observed),`${metricKey}/${basis} committed observed`);
      assert.deepEqual(numericSections(chart.likeForLike),numericSections(baseline.likeForLike),`${metricKey}/${basis} committed common`);
    }
    if (chart.annualSeries && chart.kind==='period') for (const [mode,sections] of [['observed',chart.observed],['common',chart.likeForLike]]) {
      const endpoint = chart.annualSeries[mode].at(-1);
      assert.equal(endpoint.value,sections.at(-1)?.focus?.value ?? null);
      assert.equal(endpoint.benchmark,sections.at(-1)?.focus?.benchmark ?? null);
    }
    tested += 1;
    console.log(JSON.stringify({metricKey,basis,available:chart.available,annualPoints:chart.annualSeries?.observed.length??0,parity:true,committedParity:baselineBuild?true:undefined,withoutDetail:beforeMetrics,withDetail:chartMetrics}));
    }
  }
  console.log(JSON.stringify({specialistBasisParity:tested}));
} finally {
  db.close();
  await rm(directory, { recursive: true, force: true });
}
