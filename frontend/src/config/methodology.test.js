import { describe, expect, it } from 'vitest';

import { basesForMethodMetric, buildMethodologyTree, compareBasesForMetric, FAMILY_SOURCES, gdpBasesForMetric } from './methodology.js';
import { BASIS_GUIDE } from './methodologyDetails.js';

function metric(overrides = {}) {
  return {
    key: 'inflation_cpi',
    subject: 'prices',
    label: 'CPI inflation',
    shortLabel: 'CPI inflation',
    unit: 'annual %',
    indicatorCode: 'FP.CPI.TOTL.ZG',
    rankingDirection: 'ASC',
    observationType: 'RATE',
    validChangeTypes: ['ABSOLUTE', 'PP'],
    periodAggregation: [],
    ...overrides,
  };
}

function payload(overrides = {}) {
  return {
    subjects: [
      { key: 'prices', label: 'Prices' },
      { key: 'gdp_total', label: 'Total GDP' },
    ],
    production: [
      {
        ...metric(),
        pricesBases: [
          { id: 'cpi_inflation_annual', label: 'Annual CPI inflation (%)', formula: 'A(i,t)', unit: 'annual %', rankable: true, rankDirection: 'ASC' },
        ],
      },
      {
        ...metric({
          key: 'total_current',
          subject: 'gdp_total',
          label: 'Total GDP nominal',
          unit: 'current US$',
          indicatorCode: 'NY.GDP.MKTP.CD',
          rankingDirection: 'DESC',
          observationType: 'LEVEL',
          validChangeTypes: ['ABSOLUTE', 'PERCENT', 'YOY', 'CAGR'],
          periodAggregation: [],
        }),
      },
    ],
    methodology: { universeRule: 'eligible only', pricesMovement: 'prices paragraph' },
    ...overrides,
  };
}

describe('methodology tree', () => {
  it('fails closed to null on malformed payloads', () => {
    expect(buildMethodologyTree(null)).toBeNull();
    expect(buildMethodologyTree({})).toBeNull();
    expect(buildMethodologyTree({ production: [], subjects: [] })).toBeNull();
    expect(buildMethodologyTree({ production: [{ key: 'x' }], subjects: [{ key: 'prices' }] })).toBeNull();
    expect(buildMethodologyTree(payload({ subjects: [{ label: 'no key' }] }))).toBeNull();
  });

  it('mirrors subjects, metrics and backend basis catalogs', () => {
    const tree = buildMethodologyTree(payload());
    expect(tree).not.toBeNull();
    expect(tree.families).toHaveLength(2);
    const prices = tree.families.find((f) => f.key === 'prices');
    expect(prices.label).toBe('Prices');
    expect(prices.metrics).toHaveLength(1);
    // Backend catalog basis first, then capability-gated Compare-operation entries (ABSOLUTE + PP declared).
    expect(prices.metrics[0].bases.map((b) => b.id)).toEqual(['cpi_inflation_annual', 'absolute_change', 'pp_change']);
    expect(tree.methodology.pricesMovement).toBe('prices paragraph');
  });

  it('derives GDP modes from the metric’s own capability declarations', () => {
    const flow = gdpBasesForMetric(metric({ validChangeTypes: ['ABSOLUTE', 'YOY'], periodAggregation: ['SUM', 'AVG'] }));
    expect(flow.map((b) => b.id)).toEqual(['level', 'growth', 'period_total', 'period_average']);
    const level = gdpBasesForMetric(metric({ validChangeTypes: ['ABSOLUTE'], periodAggregation: [] }));
    expect(level.map((b) => b.id)).toEqual(['level']);
    const neutral = gdpBasesForMetric(metric({ rankingDirection: 'NEUTRAL' }));
    expect(neutral[0].rankable).toBe(false);
  });

  it('gives every GDP basis a formula or an explicit no-formula statement (never blank)', () => {
    const bases = gdpBasesForMetric(
      metric({ validChangeTypes: ['ABSOLUTE', 'YOY'], periodAggregation: ['SUM', 'AVG'] }),
    );
    for (const basis of bases) {
      const hasEquation = typeof basis.formula === 'string' && basis.formula.trim() !== '';
      const hasProse = typeof basis.formulaAbsent === 'string' && basis.formulaAbsent.trim() !== '';
      expect(hasEquation || hasProse, `${basis.id} must render a formula or explicit prose`).toBe(true);
    }
    const byId = Object.fromEntries(bases.map((b) => [b.id, b]));
    expect(byId.level.formula).toBeNull();
    expect(byId.level.formulaAbsent).toMatch(/stored World Bank observation/);
    expect(byId.growth.formula).toMatch(/current \/ previous/);
    expect(byId.period_total.formula).toMatch(/sum\(values\[A\.\.B-1\]\)/);
    expect(byId.period_average.formula).toMatch(/sum\(values\[A\.\.B-1\]\) \/ N/);
  });

  it('traces every subject family to source files', () => {
    for (const key of ['gdp_per_capita', 'gdp_total', 'prices', 'trade', 'capital_flows', 'exchange', 'external', 'population']) {
      expect(Array.isArray(FAMILY_SOURCES[key]?.files) && FAMILY_SOURCES[key].files.length > 0).toBe(true);
      expect(typeof FAMILY_SOURCES[key].block).toBe('string');
    }
  });

  it('prefers catalogs and never invents family bases', () => {
    const entry = { ...metric(), pricesBases: [{ id: 'x', label: 'X' }] };
    // Catalog basis stays first; capability-declared Compare entries follow it.
    expect(basesForMethodMetric('prices', entry).map((b) => b.id)).toEqual(['x', 'absolute_change', 'pp_change']);
    expect(basesForMethodMetric('prices', metric({ validChangeTypes: [] })).map((b) => b.id)).toEqual([]);
    expect(basesForMethodMetric('gdp_total', metric({ key: 't', subject: 'gdp_total' })).length).toBeGreaterThanOrEqual(1);
  });

  it('gates Compare-operation entries on the metric’s own declarations', () => {
    const fx = compareBasesForMetric(metric({
      observationType: 'QUOTED_RATE', quotation: { convention: 'LCU_PER_USD' },
      validChangeTypes: ['ABSOLUTE', 'PERCENT', 'YOY'], periodAggregation: [],
    }));
    expect(fx.map((b) => b.id)).toEqual(['absolute_change', 'cross_rate', 'segmented_growth']);
    expect(fx.find(b => b.id === 'absolute_change').rankable).toBe(false);
    const trade = compareBasesForMetric(
      metric({ validChangeTypes: ['ABSOLUTE', 'PERCENT', 'YOY', 'CAGR'], periodAggregation: ['SUM', 'AVG'] }),
      [{ id: 'exp_period_cagr' }],
    );
    // Existing specialist CAGR basis suppresses the generic Compare CAGR entry (no duplicate).
    expect(trade.map((b) => b.id)).not.toContain('cagr');
    expect(trade.map((b) => b.id)).toContain('period_total_growth');
    expect(trade.find((b) => b.id === 'period_total_growth').rankable).toBe(false);
    expect(trade.find((b) => b.id === 'compare_period_total').formula).toBe('sum(values[S..E-1])');
    expect(trade.find((b) => b.id === 'compare_period_average').rankable).toBe(false);
    const gdp = compareBasesForMetric(metric({ validChangeTypes: ['ABSOLUTE', 'PERCENT', 'YOY', 'CAGR'], periodAggregation: [] }));
    expect(gdp.map((b) => b.id)).toEqual(['absolute_change', 'cagr', 'segmented_growth']);
    expect(compareBasesForMetric(metric({ validChangeTypes: ['PP'] })).map((b) => b.id)).toEqual(['pp_change']);
    expect(compareBasesForMetric(metric({ validChangeTypes: ['INDEX_POINT'] })).map((b) => b.id)).toEqual(['index_point_change']);
    expect(compareBasesForMetric(null)).toEqual([]);
  });

  it('documents descriptive, annual and Compare results with their distinct rules', () => {
    const index = compareBasesForMetric(metric({ observationType: 'INDEX', rankingDirection: 'NEUTRAL', validChangeTypes: ['ABSOLUTE', 'INDEX_POINT'] }));
    expect(index.every((basis) => basis.rankable === false && basis.workspace === 'compare')).toBe(true);
    expect(index.find(basis => basis.id === 'absolute_change').unit).toBe('index points');
    expect(compareBasesForMetric(metric({ observationType: 'RATE', validChangeTypes: ['ABSOLUTE','PP'] })).map(basis=>basis.unit)).toEqual(['percentage points','percentage points']);
    const trade = basesForMethodMetric('trade', metric({ key: 'exports_current', subject: 'trade', validChangeTypes: ['ABSOLUTE', 'YOY'], tradeBases: [{ id: 'exp_annual_value' }] }));
    expect(trade.find((basis) => basis.id === 'annual_yoy')).toMatchObject({ workspace: 'annual', unit: '%', rankDirection: 'DESC' });
    expect(BASIS_GUIDE.ca_average_gdp.formula).toContain('100 / (E-S)');
  });

  it('documents every Compare-operation basis id in BASIS_GUIDE', () => {
    for (const id of ['absolute_change', 'pp_change', 'index_point_change', 'cagr', 'cross_rate', 'period_total_growth', 'segmented_growth']) {
      const guide = BASIS_GUIDE[id];
      expect(guide, `${id} needs a BASIS_GUIDE entry`).toBeTruthy();
      expect(guide.how?.length).toBeGreaterThan(40);
      expect(guide.eligibility?.length).toBeGreaterThan(20);
    }
  });
});
