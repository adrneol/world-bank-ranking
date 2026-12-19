import { describe, expect, it } from 'vitest';
import { compareMethodOptions, hydrateRegistry } from './metrics.js';

describe('Compare method request mapping', () => {
  it('keeps the GDP source series separate from the selected Level operation', () => {
    for (const metricKey of [
      'total_current', 'total_constant', 'total_ppp_current', 'total_ppp_constant',
      'nominal_current', 'nominal_constant', 'ppp_current', 'ppp_constant',
    ]) {
      const level = compareMethodOptions(metricKey, { kind: 'country', iso3: 'IND' }, { kind: 'country', iso3: 'USA' })
        .find((option) => option.value === 'level');
      expect(level).toMatchObject({
        value: 'level',
        operation: 'level',
        requestBasis: metricKey,
        disabled: false,
      });
    }
  });

  it('keeps a specialized multi-series Movement basis registered as the request basis', () => {
    const basis = compareMethodOptions('current_account', { kind: 'country', iso3: 'IND' }, { kind: 'country', iso3: 'USA' })
      .find((option) => option.value === 'ca_annual_gdp');
    expect(basis).toMatchObject({
      value: 'ca_annual_gdp',
      operation: 'level',
      requestBasis: 'ca_annual_gdp',
    });
  });

  it('omits structurally unsupported CPI index levels while retaining endpoint changes', () => {
    // The application receives these capabilities from /api/indicators;
    // the static pre-bootstrap fallback only includes the original GDP metrics.
    expect(hydrateRegistry({production:[{
      key:'inflation_cpi_index',subject:'prices',label:'CPI index',observationType:'INDEX',rankingDirection:'NEUTRAL',
      validChangeTypes:['ABSOLUTE','PERCENT','INDEX_POINT'],aggregation:'OFFICIAL_ONLY',comparisonCapability:['COUNTRY','OFFICIAL_AGGREGATE','CUSTOM_GROUP'],
    }]})).toBe(true);
    const options=compareMethodOptions('inflation_cpi_index',{kind:'country',iso3:'IND'},{kind:'country',iso3:'RUS'},2004,2024);
    expect(options.some(item=>item.value==='cpi_index_annual')).toBe(false);
    expect(options.some(item=>item.value==='compare:absolute_change')).toBe(true);
    expect(options.every(item=>!item.disabled)).toBe(true);
  });
});
