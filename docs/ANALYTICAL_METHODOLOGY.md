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
| Absolute change | `B − A` | metric unit | either endpoint missing/non-finite |
| Percent change / YoY | `((B/A) − 1) × 100` | % | base missing, zero, or negative; current negative (sign change); non-finite result. Zero current with positive base = −100% (valid); both-zero = unavailable |
| Percentage-point change | `B − A` | percentage points | endpoints missing/non-finite (zero/negative rates are valid, e.g. deflation) |
| Index-point change | `B − A` | index points | endpoints missing/non-finite |
| CAGR | `((B/A)^(1/years) − 1) × 100` | % | interval ≤ 0, base ≤ 0, or end < 0 |
| Period sum / average | `Σ values[A..B−1]`, `Σ/N` | metric unit / per year | any required year missing (**strict completeness**: never zero-filled, interpolated, or partially averaged) |
| Period-total growth | `((sumB/sumA) − 1) × 100` over adjacent `[A,B)`, `[B,C)` | % | either span incomplete; sumA ≤ 0 or sign change |
| Segmented growth | percent change per segment A→B, B→C | %/segment | any segment endpoint invalid under percent rules |
| Group sum | `Σ members` | metric unit | any member missing/non-finite (strict) |
| Group ratio | `Σ numerators / Σ denominators × 100` | % | any leg missing; denominator sum ≤ 0 |
| Cross-rate | `A_per_USD / B_per_USD` | LCU-A per LCU-B | either leg missing/non-positive (denominator zero refused) |

**Period convention:** half-open `[A, B)` — 2004→2014 sums 2004…2013 (10 obs); adjacent periods are disjoint and never double-count the boundary. Specialist Movement bases define their own required sequences (documented in-app and in `domain/*Movement.js`): e.g. Prices average/cumulative use S+1…E transitions; Trade totals are inclusive S…E; Capital/External flows use S+1…E with GDP/import legs where required; FX/Population period bases use endpoints only. Cumulative inflation compounds: `Π(1+r/100) − 1` — annual rates are never summed.

*Worked example (illustrative):* A=100 (2004), B=110 (2014). Absolute = +10 units; percent = +10.0%; CAGR = `(110/100)^(1/10) − 1` ≈ +0.96%/yr. If instead A=6% and B=3% are inflation rates, the pp change is −3 pp (not −50%).

## Subject bases (Movement/Compare presentation)

- **GDP (per capita/total):** Level; Growth (YoY label for consecutive years, “Period endpoint change” otherwise); Period total/average only where SUM/AVG declared (flows).
- **Prices:** `cpi_index_annual` (descriptive, unranked), `cpi_index_period_change`; `cpi_inflation_annual/average/cumulative`; `deflator_annual/average/cumulative`. ASC competition ranking; benchmark = leave-one-out mean, gap = benchmark − focus (pp).
- **Trade:** annual value, period CAGR, period total, period average (× exports/imports). DESC competition; LOO mean benchmark.
- **Capital:** FDI annual/cumulative(S+1…E)/average; FDI/GDP annual/average/cumulative-share (`ΣFDI/ΣGDP`). No endpoint % growth (signed flows). Endpoint diagnostics unranked.
- **FX:** annual rate (display only), annual change, period change. DESC on changes; benchmark = leave-one-out **median** change. Raw levels never ranked across currencies.
- **External:** CA/GDP annual/average/cumulative-share; reserves annual stock/period change/import coverage (`R/Imports×12` months); remittances annual/cumulative/average/cumulative-intensity (`ΣRemit/ΣGDP`). Per-basis frozen LOO mean/median.
- **Population:** annual stock, endpoint change (people), endpoint growth (%). Stocks never summed/averaged.

Compare operations map these Movement bases to verified Compare operations and add the Compare-only operations in the table above (labels identical to the Methodology tab additions). Two-point Compare operations use A→C when Year C is supplied, else A→B; an unused Year B is reported (`ignoredPeriods`), never silently dropped. Year roles: A start, B optional partition/middle, C end.

## Ranking (`domain/ranking.js`)

Eligible economies only (official aggregates excluded), valid finite observation required, direction per registry (DESC/ASC; NEUTRAL refused). Ties receive **distinct ordinal positions** ordered by ISO3 ascending (deterministic total order — not competition/dense ranking) for GDP-style engines; specialist engines use competition ranking (1,1,3) as documented per family in-app. Denominator = count ranked that year/metric. Missing values are dropped, never zero. Ranks are application-derived; WDI revises history, so historical ranks can change between vintages.

## Observed vs Like-for-like

Identical formulas, different universes:
- **Observed:** each period uses all eligible economies holding that period’s required data.
- **Like-for-like:** one frozen universe of economies with every required observation for every compared interval. Movement like-for-like positions are derived comparisons within that universe (labelled “not World Bank ranks”). Compare like-for-like custom groups sum only common members present in all required years; `membershipEffect = observed absolute change − like-for-like absolute change` decomposes coverage vs within-member change. Official aggregates vs a country like-for-like universe are blocked as incomparable populations.

## Missing, zero, negative — precise rules

Missing (no row) ≠ zero (stored 0.0) ≠ unavailable (computed null with reason). Percent/CAGR refuse zero/negative bases and sign-crossing endpoints because the resulting percentage would mislead; absolute/pp/index-point differences accept any finite pair including negatives (deflation, current-account deficits, net FDI outflows are data). Group/period operations are strict: one missing member/year makes the whole result unavailable with the missing list/reason — coverage is always disclosed, never silently shrunk.
