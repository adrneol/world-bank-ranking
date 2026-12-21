/**
 * Methodology documentation content (Round 2B repair).
 *
 * Concise per-basis documentation distilled from the repository's
 * methodology source files and the backend domain catalogs — terminology
 * and formulas preserved, prose compressed for a 20–40 second read.
 * DOCUMENTATION ONLY: nothing here calculates; the detail card displays
 * these strings alongside the live backend catalog values (description,
 * formula, unit, rank wording). Where the catalog already states a fact,
 * this module does not repeat it.
 *
 * Schema:
 *   FAMILY_GUIDE[familyKey] = { benchmark, universe, missing, ranking }
 *   BASIS_GUIDE[basisId] = { how, period, eligibility, distinct, caveats[] }
 *   METRIC_SOURCES[metricKey] = { file, label } (friendly source names)
 */

export const FAMILY_GUIDE = Object.freeze({
  gdp_per_capita: Object.freeze({
    benchmark:
      'The benchmark is the unweighted mean of full-precision growth percentages for other eligible economies. Gap = focus growth − peer mean, in percentage points.',
    universe:
      'Eligible economies holding the required World Bank observations; level ranks a single year, growth compares valid pairs, periods require complete spans.',
    missing: 'Missing or invalid required observations exclude the economy — never zero-filled or interpolated.',
    ranking: 'Registry direction (DESC for GDP): 1-based ordinal positions, ties broken deterministically by ISO3.',
  }),
  gdp_total: Object.freeze({
    benchmark:
      'The benchmark is the unweighted mean of full-precision growth percentages for other eligible economies. Gap = focus growth − peer mean, in percentage points.',
    universe:
      'Eligible economies holding the required World Bank observations; level ranks a single year, growth compares valid pairs, periods require complete spans.',
    missing: 'Missing or invalid required observations exclude the economy — never zero-filled or interpolated.',
    ranking: 'Registry direction (DESC for GDP): 1-based ordinal positions, ties broken deterministically by ISO3.',
  }),
  prices: Object.freeze({
    benchmark:
      'Leave-one-out mean of other eligible economies; gap = benchmark − focus, in percentage points. Positive means lower than the average; negative means higher. The focus economy is always excluded from its own benchmark.',
    universe:
      'Observed sets are basis-specific (single years for annual bases; complete S+1..E sequences for average/cumulative). Like-for-like intersects the required sets so compared periods share one universe.',
    missing:
      'Any missing required year excludes the economy. Never average only the years that exist; never interpolate or substitute.',
    ranking: 'Lower value ranks first (ASC), competition ranking (1, 1, 3), full backend precision.',
  }),
  trade: Object.freeze({
    benchmark:
      'Leave-one-out mean of other eligible economies; gap = benchmark − focus. USD gaps for level bases, percentage-point gaps for CAGR. Never label monetary gaps as percentage points.',
    universe:
      'Annual: single-year validity. CAGR: valid endpoints with start > 0. Total/average: every year S..E inclusive. Like-for-like intersects the required sets; group restriction applies before eligibility.',
    missing:
      'Any missing required observation excludes the economy. No interpolation, no zero substitution, no partial-period averaging.',
    ranking: 'Higher value ranks first (DESC), competition ranking (1, 1, 3), full backend precision.',
  }),
  capital_flows: Object.freeze({
    benchmark:
      'Leave-one-out mean of other eligible economies; gap = country − benchmark (positive = above average). USD gaps for flow bases, percentage-point gaps for ratio bases.',
    universe:
      'Annual: single-year validity. Period bases: complete S+1..E sequences (plus GDP legs where required). Like-for-like intersects complete spans (e.g. 2005–2024).',
    missing:
      'Incomplete sequences are never prorated. Negative and zero flows are legitimate data, never dropped or zeroed.',
    ranking: 'Higher value ranks first (DESC), competition ranking (1, 1, 3). Endpoint diagnostics are unranked.',
  }),
  exchange: Object.freeze({
    benchmark:
      'Leave-one-out MEDIAN of eligible-economy change (skew-resistant: single extreme depreciations must not dominate); gap = country − median, in percentage points. Positive = depreciated more than the peer median.',
    universe:
      'Annual change needs consecutive years t−1 and t. Period change needs endpoints S and E only — no intermediates. Like-for-like intersects the required endpoint sets.',
    missing: 'Missing t−1/t or S/E excludes the economy. The application does not store historical currency-unit continuity metadata, so a currency reform may distort an otherwise calculable change.',
    ranking:
      'Ranked bases use the frozen DESC direction (higher value = rank 1, i.e. greater depreciation). The annual level is never ranked or benchmarked.',
  }),
  external: Object.freeze({
    benchmark:
      'Leave-one-out statistic frozen per basis: median for skewed raw-scale bases (reserve stock/change, remittance levels), mean for normalized ratios and coverage. Gap = country − benchmark.',
    universe:
      'Flow and ratio bases need complete S+1..E sequences (plus GDP/imports legs where required); reserve change needs endpoints S and E; annual bases need the selected year. Like-for-like intersects complete spans.',
    missing:
      'Strict completeness: any missing required leg excludes the economy. Never drop years silently or treat missing as zero.',
    ranking: 'Higher value ranks first (DESC), competition ranking (1, 1, 3). Raw scale values are size descriptors, never performance judgments.',
  }),
  population: Object.freeze({
    benchmark:
      'Leave-one-out mean of other eligible economies; gap = country − benchmark. People gaps for stock/change bases, percentage-point gaps for growth.',
    universe:
      'Annual: selected year only. Change and growth: endpoints S and E only — intermediates are mathematically unnecessary for stocks. Like-for-like intersects the required endpoint sets.',
    missing: 'Missing endpoints exclude the economy. Stocks are never summed, averaged, or sequenced to fill gaps.',
    ranking:
      'Largest ranks first (DESC), competition ranking (1, 1, 3). Higher means larger/faster — never "better".',
  }),
});

export const METRIC_SOURCES = Object.freeze({
  inflation_cpi_index: Object.freeze({ file: 'prices/method-cpiindex.txt', label: 'CPI index methodology' }),
  inflation_cpi: Object.freeze({ file: 'prices/cpiInflationmethodology.txt', label: 'CPI inflation methodology' }),
  inflation_deflator: Object.freeze({ file: 'prices/gdpDeflator.txt', label: 'GDP-deflator methodology' }),
  exports_current: Object.freeze({ file: 'trade/tademethod.txt', label: 'Trade methodology' }),
  imports_current: Object.freeze({ file: 'trade/tademethod.txt', label: 'Trade methodology' }),
  fdi_inflows: Object.freeze({ file: 'capitalflow/capitalflowmethod.txt', label: 'Capital flow methodology' }),
  fdi_inflows_pct_gdp: Object.freeze({ file: 'capitalflow/capitalflowmethod.txt', label: 'Capital flow methodology' }),
  fx_official: Object.freeze({ file: 'ExchangeRate/exchangerate.txt', label: 'Exchange rate methodology' }),
  current_account: Object.freeze({ file: 'ExternalSector/externalsector.txt', label: 'External sector methodology' }),
  reserves_ex_gold: Object.freeze({ file: 'ExternalSector/externalsector.txt', label: 'External sector methodology' }),
  remittances_received: Object.freeze({ file: 'ExternalSector/externalsector.txt', label: 'External sector methodology' }),
  population_total: Object.freeze({ file: 'population/pop.txt', label: 'Population methodology' }),
});

export const BASIS_GUIDE = Object.freeze({
  // ---------------- Prices: CPI index ----------------
  cpi_index_annual: Object.freeze({
    how: 'The published CPI index uses 2010 as the reference value of 100. The level compares the economy’s consumer prices with its own reference period. An index-point difference describes the change in the index, while annual inflation is a percentage rate.',
    period: 'Each selected year displays its own published index observation.',
    eligibility: 'Valid CPI observation in the selected year. No cross-country universe required.',
    distinct: 'Descriptive index level. Movement ranks the period percentage-change basis instead.',
    caveats: Object.freeze([
      'Index levels are not comparable across countries — the index measures within-country change over time.',
      'Compare disables raw index-level comparison between different countries. Never average raw index levels into a world CPI.',
    ]),
  }),
  cpi_index_period_change: Object.freeze({
    how: 'Endpoint percentage change between two CPI observations: cumulative over the interval, never annualized.',
    period: 'Endpoints S and E only (e.g. 2004→2014, 2014→2024, 2004→2024); intermediates unused. The two-decade results are primary, the full span is context.',
    eligibility: 'Both endpoints finite, with a strictly positive starting index. Like-for-like requires calculable results in every compared interval.',
    distinct: 'The main analytical and ranking basis for the CPI index: turns levels into comparable period change.',
    caveats: Object.freeze(['Not annualized. Movement assigns an ascending competition rank. The Compare percentage-change result for the CPI index is unranked.']),
  }),
  // ---------------- Prices: CPI inflation ----------------
  cpi_inflation_annual: Object.freeze({
    how: 'Uses the published annual CPI inflation observation directly: the annual percentage change in consumer prices. No transformation.',
    period: 'Single selected year. Each year gets its own cross-sectional ranking; no 2004→2014 movement is computed from two annual rates.',
    eligibility: 'Valid annual inflation observation in the selected year.',
    distinct: 'Snapshot rate for one year — not a period average and not a total increase. Do not subtract two annual rates to make a period change.',
    caveats: Object.freeze([]),
  }),
  cpi_inflation_average: Object.freeze({
    how: 'Arithmetic mean of the annual inflation rates over the interval, denominator E−S (the number of annual transitions).',
    period: 'Full sequence S+1 through E (e.g. 2005–2014 for 2004→2014). Year S itself is excluded: its inflation describes the transition into S, not out of it.',
    eligibility: 'Every year S+1..E valid. Never average only the years that happen to exist.',
    distinct: 'Answers the typical annual rate (e.g. 6.67%), not the total increase (21% in the classic 10/0/10 example) — that is the cumulative basis.',
    caveats: Object.freeze(['An average of 8.27% does not mean prices rose 8.27% in total.']),
  }),
  cpi_inflation_cumulative: Object.freeze({
    how: 'Compounds annual inflation over the interval: [Π(1+r/100)−1] × 100. The output is the cumulative percentage change.',
    period: 'Full sequence S+1 through E; every transition is required for the compounding.',
    eligibility: 'Every year S+1..E valid.',
    distinct: 'Cumulative inflation measures the total price-level change. Average inflation measures the typical annual rate.',
    caveats: Object.freeze([
      'Do not compute cumulative inflation by adding annual rates.',
      'Calculated from the inflation series itself, not by substituting the CPI index series.',
    ]),
  }),
  // ---------------- Prices: GDP deflator ----------------
  deflator_annual: Object.freeze({
    how: 'Uses the published annual GDP-deflator inflation observation directly: the annual growth rate of the economy-wide GDP implicit price level. No transformation.',
    period: 'Single selected year; independent annual observations.',
    eligibility: 'Valid annual observation in the selected year.',
    distinct: 'Single-year economy-wide rate — not a period average or a total price-level increase.',
    caveats: Object.freeze(['GDP-deflator inflation is economy-wide price change, not household (CPI) inflation; the two legitimately differ.']),
  }),
  deflator_average: Object.freeze({
    how: 'Arithmetic mean of annual deflator inflation rates over the interval, denominator E−S.',
    period: 'Full sequence S+1 through E (e.g. 2005–2014 for 2004→2014).',
    eligibility: 'Every year S+1..E valid; no partial-period averaging.',
    distinct: 'Typical annual rate over the period, vs the cumulative basis which totals the price-level increase.',
    caveats: Object.freeze([]),
  }),
  deflator_cumulative: Object.freeze({
    how: 'Compounds annual deflator rates over the interval: [Π(1+r/100)−1] × 100. A −2% rate contributes a factor of 0.98.',
    period: 'Full sequence S+1 through E.',
    eligibility: 'Every year S+1..E valid.',
    distinct: 'Total increase in the GDP implicit price level — not average inflation, and not real-output growth.',
    caveats: Object.freeze(['Do not sum annual rates to cumulate.']),
  }),
  // ---------------- Trade ----------------
  exp_annual_value: Object.freeze({
    how: 'Raw annual export flow in current US$, no transformation: how large was the flow in that year.',
    period: 'Single selected year; no intermediate years involved.',
    eligibility: 'Valid selected-year observation.',
    distinct: 'Snapshot scale in one year — not growth and not multi-year accumulation. Larger means larger scale, never "better".',
    caveats: Object.freeze(['Current US$ is nominal: quantities, prices, exchange rates and composition — not real-volume growth.']),
  }),
  exp_period_cagr: Object.freeze({
    how: 'Compound annual growth rate from endpoints, annualized so different interval lengths compare apples-to-apples. Not the endpoint percent change.',
    period: 'Endpoints S and E only; intermediates are not required.',
    eligibility: 'Both endpoints finite, start > 0 and end ≥ 0. A zero end is valid as −100%.',
    distinct: 'The only annualized basis; total and average use all inclusive years and are not annualized.',
    caveats: Object.freeze(['Nominal trade-value CAGR, never real export-volume growth.']),
  }),
  exp_period_total: Object.freeze({
    how: 'Sums every annual flow across the period: a cumulative nominal total, because flows accumulate and stocks do not apply here.',
    period: 'All years S..E inclusive (11/11/21 observations). Start year is included: each year is a real annual flow.',
    eligibility: 'Every year S..E valid.',
    distinct: 'Cumulative total vs the average basis (typical annual scale); rankings coincide for fixed spans but meanings differ.',
    caveats: Object.freeze([]),
  }),
  exp_period_average: Object.freeze({
    how: 'Period total divided by the year count (E−S+1): typical annual flow in USD/year.',
    period: 'Same inclusive S..E span as the total.',
    eligibility: 'Every year S..E valid.',
    distinct: 'Typical per-year scale; same ordering as the total for a fixed span, different unit and question.',
    caveats: Object.freeze([]),
  }),
  imp_annual_value: Object.freeze({
    how: 'Raw annual import flow in current US$, no transformation.',
    period: 'Single selected year.',
    eligibility: 'Valid selected-year observation.',
    distinct: 'Snapshot scale; a larger import value is scale, never automatically preferable.',
    caveats: Object.freeze(['Nominal values; larger imports do not mean a worse economy.']),
  }),
  imp_period_cagr: Object.freeze({
    how: 'Compound annual growth rate from endpoints, annualized across interval lengths.',
    period: 'Endpoints S and E only.',
    eligibility: 'Both endpoints finite, start > 0 and end ≥ 0. A zero end is valid as −100%.',
    distinct: 'Annualized growth vs the all-years total/average bases.',
    caveats: Object.freeze(['Nominal trade-value CAGR, never real import-volume growth.']),
  }),
  imp_period_total: Object.freeze({
    how: 'Sums every annual import flow across the inclusive period.',
    period: 'All years S..E inclusive.',
    eligibility: 'Every year S..E valid.',
    distinct: 'Cumulative total vs typical-year average.',
    caveats: Object.freeze([]),
  }),
  imp_period_average: Object.freeze({
    how: 'Period total divided by the year count: typical annual import flow in USD/year.',
    period: 'Same inclusive S..E span.',
    eligibility: 'Every year S..E valid.',
    distinct: 'Typical scale; same ordering as the total for a fixed span.',
    caveats: Object.freeze([]),
  }),
  // ---------------- Capital flow ----------------
  fdi_annual_value: Object.freeze({
    how: 'Raw annual FDI net inflow in current US$, directly as reported. Signed: negative means disinvestment.',
    period: 'Single selected year.',
    eligibility: 'Valid FDI observation in the year.',
    distinct: 'One-year snapshot; does not sum or average the period. Larger means larger inflow, never "best".',
    caveats: Object.freeze(['Negative and zero flows are legitimate data, never dropped or zeroed.']),
  }),
  fdi_period_cumulative: Object.freeze({
    how: 'Sums all annual net flows over the period: the total net FDI transacted. Summed flows are never a stock.',
    period: 'Full sequence S+1..E (10 observations per decade); prevents double-counting the breakpoint year.',
    eligibility: 'Every year S+1..E valid — never total only the years that exist.',
    distinct: 'Total received across the period vs the average basis (typical annual amount).',
    caveats: Object.freeze(['Do not call cumulative flows an FDI stock.', 'No endpoint % growth basis exists: FDI can be zero/negative.']),
  }),
  fdi_period_average: Object.freeze({
    how: 'Cumulative sum divided by N: typical annual net FDI in USD/year, comparable across period lengths.',
    period: 'Same complete S+1..E sequence.',
    eligibility: 'Every year S+1..E valid.',
    distinct: 'Typical-year scale; identical ranking to the cumulative for fixed spans, different question.',
    caveats: Object.freeze([]),
  }),
  fdigdp_annual_value: Object.freeze({
    how: 'World Bank FDI-net-inflows-to-GDP ratio for the year, used directly: annual intensity relative to economy size.',
    period: 'Single selected year.',
    eligibility: 'Movement requires the published annual FDI/GDP ratio for that year. Compare custom-group ratios require complete FDI and nominal GDP legs and a positive summed denominator.',
    distinct: 'Single-year intensity vs period average and cumulative share.',
    caveats: Object.freeze([]),
  }),
  fdigdp_period_average: Object.freeze({
    how: 'Arithmetic mean of the annual ratios: typical yearly intensity, each year equally weighted.',
    period: 'Full sequence S+1..E.',
    eligibility: 'Every year S+1..E valid.',
    distinct: 'Mean of ratios vs the cumulative-share basis, which weights by GDP instead.',
    caveats: Object.freeze(['Equal-weighted years despite different GDP denominators.']),
  }),
  fdigdp_period_cumulative_share: Object.freeze({
    how: 'Cumulative FDI divided by cumulative GDP over the same span (×100): the coherent cumulative intensity measure.',
    period: 'S+1..E for both numerator and denominator legs.',
    eligibility: 'Complete FDI and GDP legs for every year S+1..E and a strictly positive summed GDP denominator.',
    distinct: 'GDP-weighted cumulative share — never computed by adding annual percentages, which have different denominators.',
    caveats: Object.freeze(['Do not sum annual percentages.']),
  }),
  // ---------------- Exchange rate ----------------
  fx_annual_rate: Object.freeze({
    how: 'Annual-average official rate, local currency per US$, displayed for the selected economy and charts only.',
    period: 'Single selected year.',
    eligibility: 'Valid observation in the year, for display only — no ranking universe.',
    distinct: 'The only level basis, in currency units; the change bases are dimensionless percentages and rankable.',
    caveats: Object.freeze([
      'Raw levels must never be ranked across currencies: magnitudes reflect denomination, not strength.',
      'Compare disables raw level comparisons between different countries.',
      'Redenomination breaks comparability (100 old units = 1 new unit changes nothing real).',
    ]),
  }),
  fx_annual_change: Object.freeze({
    how: 'Year-over-year percentage change of the LCU-per-USD level. Because of the quotation, a rise means depreciation.',
    period: 'Exactly the consecutive pair t−1 and t.',
    eligibility: 'Both consecutive observations finite and the earlier rate strictly positive.',
    distinct: 'Single-year movement vs the multi-year endpoint period change.',
    caveats: Object.freeze(['Nominal bilateral vs USD only — not real, PPP, or competitiveness movement.']),
  }),
  fx_period_change: Object.freeze({
    how: 'Endpoint percentage change S→E. Exchange rates are prices, so endpoints are used directly: no summing, no averaging, no intermediates.',
    period: 'Endpoints S and E only — explicitly not the S+1..E flow rule.',
    eligibility: 'Finite S and E observations, with a strictly positive starting rate. Users must establish currency-unit continuity separately.',
    distinct: 'Long-period comparison; the annualized CAGR shown alongside is display-only with identical ordering, never a separate rank.',
    caveats: Object.freeze(['Never describe rank position as currency strength; it is nominal movement vs USD.']),
  }),
  // ---------------- External sector ----------------
  ca_annual_gdp: Object.freeze({
    how: 'Divides the stored current-dollar current-account balance by stored current-dollar GDP and multiplies by 100. The result describes the balance relative to economy size.',
    period: 'Single selected year.',
    eligibility: 'Both annual legs finite and GDP strictly positive. Compare also supports a percentage-point change between calculated annual ratios through the API.',
    distinct: 'Normalized position vs raw scale; a surplus is not automatically superior.',
    caveats: Object.freeze(['Do not rank raw US$ balances as external performance.', 'Never use absolute |CA|.']),
  }),
  ca_average_gdp: Object.freeze({
    how: 'Equal-weighted mean of the annual CA/GDP ratios over the period: typical yearly position.',
    formula: '(100 / (E-S)) * sum(t=S+1..E) [CA(t) / GDP(t)]',
    period: 'Full sequence S+1..E.',
    eligibility: 'Every year S+1..E must have both finite legs and strictly positive annual GDP.',
    distinct: 'Equal-weighted years vs the cumulative basis, which weights by GDP size.',
    caveats: Object.freeze([]),
  }),
  ca_cumulative_share: Object.freeze({
    how: 'Cumulative dollar CA divided by cumulative dollar GDP (×100): aggregate balance relative to aggregate economy size.',
    period: 'Full sequence S+1..E for both legs.',
    eligibility: 'Complete CA and GDP legs every year and a strictly positive total GDP denominator.',
    distinct: 'GDP-weighted aggregate intensity — never computed by summing annual percentages.',
    caveats: Object.freeze(['Do not sum annual CA/GDP percentages.']),
  }),
  res_annual_stock: Object.freeze({
    how: 'Reserve stock excluding gold, in current US$, reported as a size level.',
    period: 'Single selected year.',
    eligibility: 'Valid reserve-stock observation in the year.',
    distinct: 'Nominal size only — not adequacy and not a flow; never summed across years.',
    caveats: Object.freeze(['Size reflects country scale and financing needs, not reserve strength.']),
  }),
  res_period_change: Object.freeze({
    how: 'Endpoint percentage change of the reserve stock. A change in level, not accumulation.',
    period: 'Endpoints S and E only.',
    eligibility: 'Both endpoints finite, starting reserve stock strictly positive and ending stock non-negative. A zero ending stock gives −100%; a negative ending stock makes growth unavailable.',
    distinct: 'Level movement vs stock size vs import-normalized coverage.',
    caveats: Object.freeze(['USD valuation and exchange-rate effects apply. This is a change in stock value.', 'Movement and Compare both use the percentage formula. Compare also offers separate Absolute change in current US dollars and CAGR. Signed source observations remain available for inspection.']),
  }),
  res_import_coverage: Object.freeze({
    how: 'Reserves divided by annual imports, ×12: months of import coverage from ex-gold reserves.',
    period: 'Selected year (reserves and imports of the same year).',
    eligibility: 'Finite reserves and imports in the same year, with strictly positive imports. The Compare API also supports the difference in calculated months.',
    distinct: 'The only normalized adequacy proxy — which is why raw stock ranking alone can mislead.',
    caveats: Object.freeze(['Adequacy also depends on debt, regime and financing access — coverage is a proxy, not a verdict.']),
  }),
  remit_annual_value: Object.freeze({
    how: 'Personal remittances received in current US$ for the year: a flow level.',
    period: 'Single selected year.',
    eligibility: 'Valid remittance observation in the year.',
    distinct: 'Single-year flow vs cumulative total, typical scale, and GDP-normalized intensity.',
    caveats: Object.freeze(['Scale reflects population and migration, not economic performance.']),
  }),
  remit_period_cumulative: Object.freeze({
    how: 'Sums every annual remittance flow: total received across the period. Flows legitimately aggregate.',
    period: 'Full sequence S+1..E.',
    eligibility: 'Every year S+1..E valid.',
    distinct: 'Period total vs typical-year average (identical ranking, different question).',
    caveats: Object.freeze([]),
  }),
  remit_period_average: Object.freeze({
    how: 'Cumulative sum divided by N: typical annual remittance scale in USD/year.',
    period: 'Same complete S+1..E sequence.',
    eligibility: 'Every year S+1..E valid.',
    distinct: 'Typical scale; same ordering as the cumulative for fixed spans.',
    caveats: Object.freeze([]),
  }),
  remit_cumulative_intensity: Object.freeze({
    how: 'Cumulative remittances divided by cumulative GDP (×100): structural intensity, consistently dollar-based.',
    period: 'Full sequence S+1..E for both legs.',
    eligibility: 'Complete remittance and GDP legs every year and a strictly positive total GDP denominator.',
    distinct: 'The only GDP-normalized remittance basis — dollars alone cannot show dependence.',
    caveats: Object.freeze(['Do not sum annual percentages; do not read totals as dependence.']),
  }),
  // ---------------- Population ----------------
  pop_annual_value: Object.freeze({
    how: 'Mid-year de-facto population estimate for the selected year: a stock snapshot, valid for cross-country size comparison.',
    period: 'Single selected year.',
    eligibility: 'Valid estimate in the year.',
    distinct: 'Stock snapshot; annual stocks are never summed or averaged across years.',
    caveats: Object.freeze(['Estimates involve modeling — not exact headcounts. Larger is larger, never "better".']),
  }),
  pop_period_change: Object.freeze({
    how: 'Endpoint difference in people: net population added or lost. For stocks, endpoints are the correct comparison.',
    period: 'Endpoints S and E only (e.g. 2004 and 2014, not 2005–2014).',
    eligibility: 'Both endpoints finite, including a genuine zero observation.',
    distinct: 'Absolute people added (size-sensitive) vs the scale-neutral growth basis.',
    caveats: Object.freeze(['Net change only — never label it births or natural increase; it includes migration and mortality.']),
  }),
  pop_period_growth: Object.freeze({
    how: 'Endpoint ratio minus one: scale-neutral percent growth, comparable across countries of any size.',
    period: 'Endpoints S and E only.',
    eligibility: 'Both endpoints finite and the earlier population strictly positive.',
    distinct: 'Relative growth vs absolute change; the annualized CAGR shown alongside shares its ordering and is display-only, never a fourth basis.',
    caveats: Object.freeze(['No welfare or performance claims follow from faster growth.']),
  }),
  // ---------------- GDP families (documented from backend code) ----------------
  level: Object.freeze({
    how: 'Stored World Bank observation for the selected year, ranked with no transformation.',
    period: 'Single selected year.',
    eligibility: 'Valid observation in the year.',
    distinct: 'Level answers how large the annual GDP observation is. Growth answers how it changed. The eight GDP metrics do not declare period sum or average.',
    caveats: Object.freeze([]),
  }),
  growth: Object.freeze({
    how: 'Consecutive years use the annual YoY formula. Longer spans compare endpoints ((value(E)/value(S)) − 1) × 100. Interior observations are unnecessary.',
    period: 'YoY uses t−1 and t. A longer interval uses S and E, with A→B, B→C and A→C shown when three ordered years are selected.',
    eligibility: 'Finite endpoints with a positive earlier value and a non-negative later value. A zero current value gives −100%; missing, zero or negative bases and sign-crossing endpoints are unavailable.',
    distinct: 'Orders economies by percentage change (rank 1 = highest growth), not by level — with a peer average for context.',
    caveats: Object.freeze(['Current-price and current-PPP GDP changes can reflect prices or conversion effects alongside volume change. Constant-price measures track output volume in their stated basis.']),
  }),
  period_total: Object.freeze({
    how: 'The backend adds annual flows from the start year up to, and excluding, the end year.',
    period: 'Every year A..B−1 must be present.',
    eligibility: 'Complete span required; gaps exclude the economy.',
    distinct: 'Cumulative span total vs typical-year average; ordered under the registry direction.',
    caveats: Object.freeze([]),
  }),
  period_average: Object.freeze({
    how: 'Backend AVG operation: span sum divided by N. Typical annual scale over the period.',
    period: 'Every year A..B−1 must be present.',
    eligibility: 'Complete span required; gaps exclude the economy.',
    distinct: 'Typical-year scale vs cumulative total.',
    caveats: Object.freeze([]),
  }),
  // ---------------- Compare-only operations (documented in the same format) ----------------
  absolute_change: Object.freeze({
    how: 'Subtracts the selected start observation from the selected end observation, value(E) − value(S). Equal endpoints yield a genuine zero.',
    period: 'A is the start and C is the end (B is the end in a two-year request without C). When A < B < C, Compare reports A→B, B→C and A→C. Each difference uses only its own endpoints S and E.',
    eligibility: 'Both endpoints valid and finite. Offered only where the registry declares ABSOLUTE change.',
    distinct: 'Expresses monetary differences in the applicable currency, rate differences in percentage points and index differences in index points. Dedicated percentage-point and index-point operations remain available where declared.',
    caveats: Object.freeze(['Absolute change is scale-sensitive.']),
  }),
  pp_change: Object.freeze({
    how: 'Subtracts the start rate from the end rate, expressed in percentage points. A change from 3.0% to 1.5% is −1.5 percentage points.',
    period: 'Each selected interval uses its own endpoints S and E. With A < B < C, Compare returns A→B, B→C and A→C.',
    eligibility: 'Both endpoints finite, including zero or negative rates. Requires a declared PP capability; RATE metrics offer this in the picker and the API also supports declared ratio metrics.',
    distinct: 'The correct difference for rates already measured in percent; percent change would misstate it.',
    caveats: Object.freeze(['Do not attach a percent sign to a percentage-point difference.']),
  }),
  index_point_change: Object.freeze({
    how: 'Subtracts the start index from the end index, in index points. A change from 105 to 110 is +5 index points.',
    period: 'Each selected interval uses its own endpoints S and E. With A < B < C, Compare returns A→B, B→C and A→C.',
    eligibility: 'Both endpoints valid. Offered only for INDEX metrics declaring INDEX_POINT change.',
    distinct: 'Index points are not percentage points and not percent: the index level retains its own reference base.',
    caveats: Object.freeze(['Index levels remain within-country measures; a point difference does not make levels comparable across countries.']),
  }),
  cagr: Object.freeze({
    how: 'The compound annual growth rate is the constant yearly rate that carries value(S) to value(E) over E−S years. It annualizes the endpoint change.',
    period: 'Each selected interval uses its own endpoints S and E. With a middle year, A→B, B→C and A→C are reported. Annualization uses the calendar distance E−S.',
    eligibility: 'Positive interval, valid endpoints, start strictly greater than zero; a zero or negative start, or a negative end, is unavailable (never −100% by invention).',
    distinct: 'Annualized growth vs total percent change over the whole span. Specialist CAGR bases (trade) state the same formula under their Movement labels.',
    caveats: Object.freeze(['CAGR is a smoothed endpoint rate: it ignores everything between the endpoints.', 'In Movement, FX and Population CAGR are display-only companions; this entry documents the Compare CAGR operation.']),
  }),
  cross_rate: Object.freeze({
    how: 'Divides the first economy’s LCU-per-USD rate by the second’s (A_per_USD / B_per_USD), giving units of currency A per unit of currency B for the same year.',
    period: 'Single selected year; both legs must be the same year.',
    eligibility: 'Two countries with finite, strictly positive official rates in the same year under the LCU-per-USD quotation. Aggregates and custom groups are unavailable.',
    distinct: 'The only Compare operation that converts between two non-USD currencies; it ranks nothing.',
    caveats: Object.freeze(['Nominal bilateral conversion only — not purchasing-power parity and not a competitiveness measure.', 'Redenomination breaks in either leg break comparability.']),
  }),
  period_total_growth: Object.freeze({
    how: 'Sums each adjacent period [A, B) and [B, C), then takes the percent change between the two totals: ((sumB/sumA) − 1) × 100.',
    period: 'A < B < C defines two adjacent half-open periods. B belongs only to the second period. If B is omitted, the comparison is unavailable because the split is missing.',
    eligibility: 'SUM-capable flow metrics only; every required year in both periods valid; first total strictly positive with no sign change between totals.',
    distinct: 'Compares accumulated flows period-over-period, unlike endpoint percent change which compares single years.',
    caveats: Object.freeze(['Period totals are summed flows, never stocks.', 'Missing years make the comparison unavailable — periods are never partially summed.']),
  }),
  segmented_growth: Object.freeze({
    how: 'Computes percent change separately for A→B, B→C and A→C. Like-for-like freezes the common comparison universe; observed uses each selected entity’s available data and coverage.',
    period: 'A and C are required. Optional B partitions the analysis when A < B < C. With B omitted, the direct A→C percent change is reported.',
    eligibility: 'PERCENT-capable metrics; valid endpoints per segment with positive bases and no sign change; like-for-like additionally requires the frozen common universe (see Observed vs Like-for-like).',
    distinct: 'Shows whether growth accelerated or slowed between segments, instead of one blended rate for the whole span.',
    caveats: Object.freeze(['Segment percentages are not annualized and do not compound into the A→C percent by addition.']),
  }),
  stored_level: Object.freeze({
    how: 'Reads the published signed current-account balance. Nominal size is distinct from the Movement ratio to GDP.', period: 'One selected observation year.',
    eligibility: 'A finite stored observation, including a genuine deficit or zero.', distinct: 'The Data and Rank workspaces use the stored annual balance. Movement offers the normalized CA/GDP bases.', caveats: Object.freeze(['Nominal balance size is not a welfare or external-performance ranking.']),
  }),
  annual_yoy: Object.freeze({
    how: 'Compares the current stored annual observation against the exact previous calendar year. The backend returns a null result and a reason when growth is undefined.',
    period: 'Selected year t and its immediate predecessor t−1.', eligibility: 'Both finite, earlier value > 0 and current value ≥ 0. An equal positive pair is 0%; a zero current value is −100%. Zero or negative bases and positive-to-negative changes are unavailable.',
    distinct: 'Data and YoY use annual growth where declared. Overview history shows derived growth for eligible non-negative or positive-only series. Specialist Movement retains its separate basis and rank rules.', caveats: Object.freeze(['Nominal value growth includes prices and exchange rates where relevant. For signed flows, absolute change remains meaningful when ordinary growth is undefined.']),
  }),
  compare_period_total: Object.freeze({
    how: 'Sums the complete generic half-open annual flow span. Compare applies this operation separately to each selected interval.', period: '[S,E), including S and excluding E. A middle year produces A→B, B→C and A→C intervals.',
    eligibility: 'SUM-capable flows only, with every required annual observation present.', distinct: 'Generic Compare API period total differs from specialist Movement boundaries. Adjacent half-open spans do not double-count the split year.', caveats: Object.freeze([]),
  }),
  compare_period_average: Object.freeze({
    how: 'Divides the complete half-open flow sum by E−S to produce a typical annual amount.', period: '[S,E), including S and excluding E. A middle year produces A→B, B→C and A→C intervals.',
    eligibility: 'AVG-capable flows only, with every required annual observation present.', distinct: 'Generic Compare API average uses a half-open span. The output unit is the source metric unit representing the average annual amount.', caveats: Object.freeze([]),
  }),
});

export default { FAMILY_GUIDE, METRIC_SOURCES, BASIS_GUIDE };
