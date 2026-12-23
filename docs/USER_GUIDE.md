# User Guide

A complete, illustrated guide to using the World Bank Economic Research Platform. Every number you see is calculated by the backend from stored World Bank (WDI) observations — the browser never calculates ranks or growth itself. Screenshots were captured from the real application against local test databases (no live writes); the homepage screenshot reflects the current wording and Guide link.

![Home](assets/screenshots/home/home-light-1440.png)
*Home: entry points into every workspace. The header keeps Home / Guide / Methodology / About visible; all nine analytical workspaces live behind “Explore analysis”.*

## Shared controls (read this first)

Most analytical views share a filter bar: **Focus country**, **Analysis** (subject: GDP per capita, Total GDP, Prices, Trade, Capital Flows, Exchange Rate, External Sector, Population), **Metric** (the canonical series within the subject — e.g. Nominal Current US$ vs Real Constant 2015 US$ vs PPP), and **Year** (`Latest available` follows new data; an explicit year stays pinned when shared by URL). Data replaces Year with **Period start/end**. Rank/YoY verification adds **Neighbors** (0–50, default 5). Movement, Compare and Status have their own controls and hide the global bar; the underlying selections still follow you between views.

- **Country initialization:** an explicit URL (`country=IND`) or your pick always wins; otherwise the app uses an IP-based geolocation hint when available, and otherwise leaves the economy unselected until you pick one. It never silently overrides your explicit choice.
- **Missing is missing:** countries without a required observation are excluded and reported — never treated as zero. Genuine zeros are data and behave differently (e.g. −100% from a positive base is valid; growth *from* zero is undefined).
- **Charts:** most time charts offer **Bar chart / Line chart**, **Y-axis Auto** (scales to visible years) / **Fixed** (same scale across windows), and **Inspect series** with hover/keyboard guides at selected years. On narrow screens charts scroll horizontally; axes stay stationary.
- **Theme:** the moon/sun button toggles light/dark (remembered per browser).

## Home, Guide, Methodology, About

**Home** introduces families and links into workspaces. **Guide** is the in-app, chapter-based help page with seven chapters (Getting started, Overview, Movement, Compare, Data, Rank, YoY): short visual walkthroughs showing the real controls for a concrete example — switching Movement between a single period and two periods (2000/2010/2020), Compare between its example bases, and Overview between Value and Growth (%) — ending in a “Try this analysis” link that opens the workspace with that example applied. Examples follow your detected/selected economy (India when detection is unavailable; Compare never selects the same economy twice). On phones and tablets the chapter selector is the same custom dropdown used across the application; the layout adapts in light and dark themes. It explains how to use the application; formulas and eligibility rules remain in **Methodology**. **About** states scope and attribution. **Methodology** is the in-app reference: pick **Family → Metric → Basis** to read what it measures, how it is calculated, its exact formula, period/eligibility rules, ranking, benchmark, universe, missing-data handling, unit, WDI indicator code, and caveats. It is built from the same registry the app runs on, so it cannot drift from the calculations.

![Methodology Absolute change](assets/screenshots/methodology/methodology-after-detail.png)
*Methodology detail for a Compare operation (Absolute change), in the standard format. The “Observed vs Like-for-like” row explains both modes on every basis.*

![Methodology before](assets/screenshots/methodology/methodology-before-detail.png)
*The same detail card before the Compare-operation entries were added — layout, typography and grid are unchanged; new bases are additional cards in the existing browsing flow.*

## Overview

**Purpose:** explore one economy’s indicator history and compare a selected year with neighbours in time. **Controls:** Focus country, Analysis/Metric, Year. **Read:** focus cards (latest value, rank context where applicable), the history chart (switch Bar/Line; Auto scales to visible years, Fixed keeps one scale), and the year-comparison evidence below. Use it to answer “how did India’s GDP per capita evolve, and what changed by 2024?” — then open Data for the raw annual table or Movement for formal start/middle/end analysis.

![Overview](assets/screenshots/overview/overview-light-1440.png)
*Overview for India, nominal GDP per capita, latest year.*

![Overview mobile dark](assets/screenshots/overview/overview-mobile-dark-390.png)
*Same view on mobile in dark theme: filters stack, charts scroll horizontally.*

**Common mistake:** comparing nominal (current-price) growth with real (constant-price) growth as if they were the same — pick Metric deliberately (see walkthroughs).

## Data

**Purpose:** inspect underlying annual observations. **Controls:** Period start/end, Analysis/Metric, Focus country. **Read:** the yearly evidence table (value per year, with YoY where computable). This is the place to verify a chart endpoint or investigate a missing year: gaps appear as unavailable, never as zeros.

![Data](assets/screenshots/data/data-light-1440.png)
*Annual observations for the selected economy and range.*

## Rank

**Purpose:** level ranking for one year. Sub-tabs: **Full ranking** (paginated, searchable by name/ISO3 or exact rank like `#100`) and **Verify <economy>** (the focus economy with N neighbours each side — use it to audit a rank claim). **Rules:** only eligible economies (official aggregates are never ranked) with a valid observation that year are ranked; direction follows the registry (higher-first for GDP sizes, lower-first for inflation); ties get distinct positions ordered by ISO3. Denominators change by year because data availability changes — that is expected, not an error.

![Full ranking](assets/screenshots/rank/rank-light-1440.png)
*Full ranking table for the selected year/metric.*

![Rank verification](assets/screenshots/rank/rank-verify-light-1440.png)
*Verification window around the focus economy; neighbours are explicit so you can check the ordering by hand.*

## Movement

**Purpose:** “what changed between periods, and did positions move because economies changed or because the population changed?” **Controls:** Focus country, Analysis, Metric, **Basis**, **Start year**, optional **Middle year**, **End year**, and **Observed / Like-for-like** mode. Sub-tabs: Overview, Universe & coverage, Decomposition, Evidence.

Bases depend on the metric family (full list in [Analytical Methodology](ANALYTICAL_METHODOLOGY.md)): for GDP — Level, Growth (YoY for consecutive years, period endpoint change otherwise), Period total/average where declared; for Prices/Trade/Capital/FX/External/Population — their canonical metric-specific bases (annual value, CAGR, cumulative, average, period change/growth, coverage…). Unsupported basis+metric combinations are not offered; a deep link to one fails closed with a reason.

**Start/middle/end semantics:** with a middle year you get two adjacent intervals (start→middle, middle→end) plus the full span. Example — 2000→2010 with middle 2005 splits into 2000–2005 and 2005–2010. Period-versus-period questions (“2000–2010 vs 2010–2020”) are asked here (start 2000, middle 2010, end 2020) or in Compare with Years A/B/C.

![Movement](assets/screenshots/movement/movement-light-1440.png)
*India, GDP per capita growth: 2000→2005 (+60.47%), 2005→2010 (+89.66%), 2000→2010 (+204.35%), each with rank/eligible, peer average and percentage-point difference.*

![Movement periods](assets/screenshots/movement/movement-periods-light-1440.png)
*Total GDP level movement with explicit start/middle/end years.*

![Movement mobile dark](assets/screenshots/movement/movement-mobile-dark-390.png)
*Movement on a phone: controls stack; tables/charts remain inspectable by scrolling.*

**Like-for-like in Movement:** Observed lets each interval use all eligible economies with its required data. Like-for-like freezes one universe — economies with every required observation for every compared interval — so rank/benchmark changes cannot be caused by countries entering or leaving. Like-for-like positions are *derived comparison positions, not World Bank ranks* (the app labels them as such). Use Observed for “the world as reported each period”; use Like-for-like to isolate genuine movement.

## YoY

**Purpose:** year-over-year percent-change ranking for one year. Sub-tabs: **YoY ranking** and **Verify <economy>**. YoY = `((current/previous) − 1) × 100` on raw values. It is unavailable (with a reason) when either year is missing, the previous year is ≤ 0, or the sign flips to negative — never shown as 0%. A fall to exactly zero from a positive base is a valid −100%.

![YoY](assets/screenshots/yoy/yoy-light-1440.png)
*YoY ranking: fastest/slowest growers with valid consecutive pairs only.*

## Compare

**Purpose:** compare two entities — countries, official aggregates, or custom groups (your own member sums/weighted ratios where the metric supports them) — under one registered operation. **Controls:** Entity A/B (Country/Aggregate/Group), Analysis, Metric, **Basis**, **Comparison mode** (Observed/Like-for-like), **Start year** (required), **Middle year** (optional partition), **End year** (required for two-endpoint UI methods). With three ordered years, endpoint methods report the adjacent intervals and full span.

Available operations depend on the metric’s declared capabilities. Period Reserve-Stock Change reports percent growth, Absolute change reports the applicable monetary difference, and CAGR reports annualized growth. Differences of rates and indexes are shown in percentage points and index points respectively. Absolute FX changes remain available for each economy, with the cross-economy gap and shared plot unavailable when currency denominations cannot be verified. FX percentage change and cross-rates retain their own meanings. Raw FX and CPI index level comparisons between different countries are refused. Custom groups require a group-capable metric (SUM totals or weighted ratios).

![Compare Observed](assets/screenshots/compare/compare-observed-light-1440.png)
*India vs United States, Total GDP (current US$), Observed mode.*

![Compare Like-for-like](assets/screenshots/compare/compare-like-for-like-light-1440.png)
*Same entities in Like-for-like mode: the Common universe panel shows candidates (213), complete-at-every-year (202), peer reference set (200) and exclusions (13). For transformed rankings the panel also shows the mathematically eligible ranking cohort separately.*

![Compare percent change](assets/screenshots/compare/compare-bar-fixed-light-1440.png)
*Percent-change comparison; charts can be switched between bar and line with Auto/Fixed Y-scales.*

**Like-for-like in Compare** preserves common raw observation coverage for custom-group subtotals and weighted ratios. Country rankings use a separate common population of economies with calculable results in every selected ranking interval. The Common universe panel identifies raw-complete economies that fail a mathematical condition, such as a zero growth base. The observed-minus-common-member change remains the membership/coverage effect. Official aggregates keep their published values in Observed mode, and like-for-like gaps involving them are unavailable. When in doubt, read “How coverage is handled” under the mode toggle.

## Coverage

**Purpose:** explain denominators. Shows eligible universe, valid observations, and missing counts for the selected indicator/year/country, including why totals change between years (availability, not world population). **Use it whenever a rank denominator surprises you.**

![Coverage](assets/screenshots/coverage/coverage-light-1440.png)
*Coverage evidence for the selected indicator and year.*

## Audit

**Purpose:** trace a published value to its stored observation: value + raw decimal string, unit, indicator, World Bank release vintage (`wb_last_updated`), retrieval time, and database generation. **Use it to answer “is this number really the World Bank observation, from which vintage?”** Audit/inspect views retain deliberate historical selections.

![Audit](assets/screenshots/audit/audit-light-1440.png)
*Source verification for the selected observation.*

## Status

**Purpose:** operational truth for the serving dataset: serving store, vintage, last successful check vs last economic write, generation, TTL/auto-refresh state, refresh progress/history, and indicator monitoring. “Refresh now” is an administrator action (the backend authorizes manual refresh separately); the reliable operator path is `npm run refresh:http` — see [CLI Reference](CLI_REFERENCE.md). A failed refresh never blanks the app: the last validated dataset keeps serving and Status says so explicitly.

![Status](assets/screenshots/status/status-light-1440.png)
*Data Status: freshness, generation and refresh evidence for the serving store.*

## Worked research walkthroughs

**1. India’s development over time.** Overview → India, GDP per capita. Compare **Nominal — Current US$** (what income was measured in current dollars) with **Real — Constant 2015 US$** (inflation-adjusted) and **PPP — Constant 2021 intl$** (price-level-adjusted). Same economy, three different questions — never interchange them.

**2. India vs another economy.** Compare → Entity A India, Entity B United States, Analysis Total GDP, Metric Current US$, Basis *Level*, years 2000/2010/2020, Observed. Then switch Basis to *Period endpoint change* and mode to *Like-for-like*. Levels answer “how large” and percent change answers “how fast”. Like-for-like freezes the mathematically eligible population behind transformed country ranks.

**3. Two periods: 2000–2010 vs 2010–2020.** Movement → Start 2000, Middle 2010, End 2020. GDP growth basis reports each segment and the full 2000→2020 span; flows (exports/FDI/remittances under their metrics) report period totals/averages over the same partition. In Compare, Segmented growth and Growth in adjacent period totals formalize the same partition for two entities.

**4. Nominal vs constant, total vs per-capita.** Total GDP asks “how big is the economy”; per-capita asks “output per person”. Constant-price series remove domestic inflation (2015 US$ or 2021 PPP intl$ bases); current-price series do not. Ranking countries by total current US$ mostly ranks size; by constant per-capita PPP it ranks inflation-adjusted average output — read the Metric label before quoting a rank.

**5. YoY growth check.** YoY → India, Real GDP per capita, latest year with a pair. Verify tab shows neighbours so you can confirm the ordering; if YoY is unavailable, open Data to see which year is missing or non-positive.

**6. Historical rank check.** Rank → Verify India for 2004, 2014, 2024 (same metric). Ranks legitimately move when WDI revises history or availability changes — Coverage explains the denominator each year; Audit pins the vintage behind the values.

**7. Missing-data investigation.** Pick a small economy/year in Coverage, then Data for the range: missing years stay blank-with-reason. Period bases requiring complete spans will be unavailable for that economy — by design, not a bug.

**8. Freshness check.** Status: confirm serving store, vintage date, and that the last check is within TTL; run `npm run db:verify` locally for both stores (see Operations). Never edit the About-page date labels to fake freshness.

**Chart tips for every walkthrough:** switch Bar/Line to suit the question (bars compare discrete intervals; lines show trajectories), use Fixed Y-axis when comparing slopes across windows, and hover/step through years with Inspect to read exact values instead of estimating from pixels.
