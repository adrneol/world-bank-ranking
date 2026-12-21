# Analytical Methodology

Authoritative reference for the implemented calculations. Formulas below are traced to `backend/src/domain/*` (pure functions, heavily unit-tested); the in-app Methodology tab presents the same methods in concise form. Illustrative numbers are invented for arithmetic demonstration, not World Bank observations.

## Indicators (canonical registry, `backend/src/config.js`)

| Metric key | World Bank code | Unit | Meaning (price/currency basis) | Ranking |
|---|---|---|---|---|
| `nominal_current` | NY.GDP.PCAP.CD | current US$ | GDP per capita, current prices, USD | DESC |
| `nominal_constant` | NY.GDP.PCAP.KD | constant 2015 US$ | GDP per capita, constant prices (real), USD | DESC |
| `ppp_current` | NY.GDP.PCAP.PP.CD | current intl$ | GDP per capita PPP, current intl$ | DESC |
| `ppp_constant` | NY.GDP.PCAP.PP.KD | constant 2021 intl$ | GDP per capita PPP, constant intl$ | DESC |
| `total_current` | NY.GDP.MKTP.CD | current US$ | Total GDP, current prices | DESC |
| `total_constant` | NY.GDP.MKTP.KD | constant 2015 US$ | Total GDP, constant prices (real) | DESC |
| `total_ppp_current` | NY.GDP.MKTP.PP.CD | current intl$ | Total GDP PPP, current intl$ | DESC |
| `total_ppp_constant` | NY.GDP.MKTP.PP.KD | constant 2021 intl$ | Total GDP PPP, constant intl$ | DESC |
| `inflation_cpi` | FP.CPI.TOTL.ZG | annual % | CPI inflation (consumer prices) | ASC |
| `inflation_cpi_index` | FP.CPI.TOTL | index 2010=100 | CPI index level (within-country only) | — (descriptive) |
| `inflation_deflator` | NY.GDP.DEFL.KD.ZG | annual % | GDP deflator inflation (economy-wide prices) | ASC |
| `exports_current` | NE.EXP.GNFS.CD | current US$ | Exports of goods & services (flow, nominal) | DESC |
| `imports_current` | NE.IMP.GNFS.CD | current US$ | Imports of goods & services (flow, nominal) | DESC |
| `fdi_inflows` | BX.KLT.DINV.CD.WD | current US$ | FDI net inflows (signed flow) | DESC |
| `fdi_inflows_pct_gdp` | BX.KLT.DINV.WD.GD.ZS | % of GDP | FDI intensity ratio | DESC |
| `fx_official` | PA.NUS.FCRF | LCU per US$ | Official exchange rate, annual average (quoted rate) | level unranked; changes DESC |
| `current_account` | BN.CAB.XOKA.CD | current US$ | Current-account balance (signed) | DESC on normalized bases |
| `reserves_ex_gold` | FI.RES.XGLD.CD | current US$ | Reserves excluding gold (stock) | DESC (size only) |
| `remittances_received` | BX.TRF.PWKR.CD.DT | current US$ | Personal remittances received (flow) | DESC |
| `population_total` | SP.POP.TOTL | people | Total population (stock, mid-year estimate) | DESC |

Each registry entry also declares `observationType` (LEVEL/FLOW/RATE/RATIO/INDEX/QUOTED_RATE), valid change types, period aggregation (SUM/AVG for FLOW metrics only), group aggregation, sign domain and comparison capability. Unsupported combinations fail closed with a machine-readable reason. Production indicator codes are immutable via environment (see Configuration Guide).

## Core transforms (`domain/transforms.js`, `domain/yoy.js`)

All arithmetic uses stored unrounded values (`value` REAL; `value_raw` is audit text). Rounding is presentation-only.

| Operation | Formula | Unit | Undefined when |
|---|---|---|---|
| Absolute change | `B − A` | applicable monetary or other level unit, percentage points for rates/ratios, index points for indexes | either endpoint missing/non-finite |
| Percent change / YoY | `((B/A) − 1) × 100` | % | base missing, zero, or negative; current negative (sign change); non-finite result. Zero current with positive base = −100% (valid); both-zero = unavailable |
| Percentage-point change | `B − A` | percentage points | endpoints missing/non-finite (zero/negative rates are valid, e.g. deflation) |
| Index-point change | `B − A` | index points | endpoints missing/non-finite |
| CAGR | `((B/A)^(1/years) − 1) × 100` | % | interval ≤ 0, base ≤ 0, or end < 0 |
| Generic Compare API period sum / average | `Σ values[S..E−1]`, `Σ/(E−S)` | metric unit (average is the typical annual amount) | any required year missing |
| Period-total growth | `((sumB/sumA) − 1) × 100` over adjacent `[A,B)`, `[B,C)` | % | either span incomplete; sumA ≤ 0 or sign change |
| Segmented growth | percent change per interval A→B, B→C, A→C (direct A→C when B is absent) | %/interval | any interval endpoint invalid under percent rules |
| Group sum | `Σ members` | metric unit | any member missing/non-finite (strict) |
| Group ratio | `Σ numerators / Σ denominators × 100` | % | any leg missing; denominator sum ≤ 0 |
| Cross-rate | `A_per_USD / B_per_USD` | LCU-A per LCU-B | either leg missing/non-positive (denominator zero refused) |

**Period conventions** — Generic Compare API sum/average and adjacent-period growth use half-open `[S,E)`. For 2004→2014 this means 2004…2013 (10 observations). Specialist Movement bases retain their own boundaries and the corresponding Compare Movement methods reuse them. Prices average/cumulative use S+1…E transitions, Trade totals use inclusive S…E (adjacent totals each include their common boundary), Capital/External flows use S+1…E with GDP/import legs where required, and FX/Population endpoint bases use S and E. Cumulative inflation in percent is `[Π(1+r/100)−1] × 100`.

*Worked example (illustrative):* A=100 (2004), B=110 (2014). Absolute = +10 units; percent = +10.0%; CAGR = `(110/100)^(1/10) − 1` ≈ +0.96%/yr. If instead A=6% and B=3% are inflation rates, the pp change is −3 pp (not −50%).

## Subject bases (Movement/Compare presentation)

- **GDP (per capita/total)** — Level and Growth (YoY for consecutive years, period endpoint change otherwise). The eight GDP metrics do not declare SUM/AVG. The level has no peer benchmark. Growth uses an unweighted other-economy mean, with focus minus mean in percentage points.
- **Prices:** `cpi_index_annual` (descriptive, unranked), `cpi_index_period_change`; `cpi_inflation_annual/average/cumulative`; `deflator_annual/average/cumulative`. ASC competition ranking; benchmark = leave-one-out mean, gap = benchmark − focus (pp).
- **Trade:** annual value, period CAGR, period total, period average (× exports/imports). DESC competition; LOO mean benchmark.
- **Capital:** FDI annual/cumulative(S+1…E)/average; FDI/GDP annual/average/cumulative-share (`ΣFDI/ΣGDP`). No endpoint % growth (signed flows). Endpoint diagnostics unranked.
- **FX:** annual rate (display only), annual change, period change. DESC on changes; benchmark = leave-one-out **median** change. Raw levels never ranked across currencies.
- **External:** CA/GDP annual/average/cumulative-share; reserves annual stock/period change/import coverage (`R/Imports×12` months); remittances annual/cumulative/average/cumulative-intensity (`ΣRemit/ΣGDP`). Per-basis frozen LOO mean/median.
- **Population:** annual stock, endpoint change (people), endpoint growth (%). Stocks never summed/averaged.

Compare supports the Movement bases using registered operation mappings, plus capability-approved Compare-only operations. A is the starting year, C the end, and B is optional. If C is absent, a two-year request uses B as the endpoint. With A < B < C, endpoint operations and generic/specialist period operations generate A→B, B→C and A→C. Adjacent-period total growth compares `[A,B)` with `[B,C)` and is unavailable without the split. Segmented growth can provide a direct A→C change with B omitted. Cross-rate uses one year, with currency A divided by currency B for the same quotation year.

**Period Reserve-Stock Change** uses the same endpoint percentage formula in Movement and Compare. The separate Absolute change basis reports the current-US-dollar difference. CAGR remains available as an annualized change. Compare reports absolute FX changes for each selected economy in its own currency units. It withholds a cross-economy gap and shared chart because the stored data do not establish a common currency denomination. Absolute FX changes have no cross-economy rank. Percentage-based nominal FX changes and compatible cross-rate calculations remain available.

Generic Compare reports entity A minus entity B wherever a gap is available and has no Movement leave-one-out peer benchmark. The annual CA/GDP, average CA/GDP and cumulative share are calculated from nominal WDI current-account and GDP legs. Average annual CA/GDP is `100 × mean(CA(t)/GDP(t))`. The cumulative share is the ratio of sums times 100. Ex-gold reserve import coverage is `12 × reserves/imports` months, with positive imports required.

## Ranking (`domain/ranking.js`)

Eligible economies with valid finite values enter ranks, while official aggregates and custom groups do not. Data and Rank use the registry level direction (DESC or ASC, NEUTRAL unranked) and ordinal ISO3 tie-breaks. The YoY workspace and GDP growth Movement rank the calculated percentage change descending with ordinal ISO3 tie-breaks. Specialist Movement rankable bases use competition ranking (1,1,3). Compare attaches country ranks only on supported level, endpoint-change and specialist period outputs, using its family ranker. Generic period-total growth, generic period sums/averages, segmented growth and cross-rate have no country rank. Denominators count actually ranked economies. Historical revisions can change application-derived ranks between source vintages.

## Observed vs Like-for-like

Movement observed rankings use the calculable economy population for each period. Movement like-for-like rankings intersect those calculable sets across all selected periods. Mean or median peer benchmarks exclude the focus economy and apply the selected family/basis gap direction.

Compare observed uses the selected entity observations and per-year member coverage. An observed group can disclose an available-member subtotal, with dependent comparisons blocked when coverage is incomplete. Like-for-like group membership uses the existing common-member intersection across required observations. Country rankings of transformed results intersect the mathematically eligible countries across every ranked interval and use that same denominator in each rank frame. For example, an economy with a zero starting export value can be raw-complete but ineligible for a common percentage-growth rank. The Common universe panel displays the observation-based coverage separately from the common ranking cohort. Multi-leg bases also test calculability across the selected intervals. Peer reference sets exclude the selected countries and group members. Weighted group ratios use sums of the registered numerator and denominator, and `membershipEffect = observed absolute change − like-for-like absolute change` where both are available. Published aggregate coverage cannot be recomputed as the common member set, so like-for-like gaps involving them are blocked.

## Missing, zero, negative — precise rules

Missing observations, stored zeroes and undefined computed values have distinct meanings. Generic percent change, YoY, CAGR and reserve-stock percentage change reject non-positive bases and negative ending observations. A zero ending observation with a positive base yields −100%. Absolute, percentage-point and index-point differences accept finite signed values, including negative reserve-stock observations as originally stored. The specialist CPI-index, FX and population percentage functions retain their own existing endpoint checks. The application does not store currency-unit continuity metadata, so changes across a redenomination require separate interpretation. Strict period operations require all specified years. Compare discloses partial observed groups and blocks dependent transformations, while common-member calculations use the explicitly identified common subset.
