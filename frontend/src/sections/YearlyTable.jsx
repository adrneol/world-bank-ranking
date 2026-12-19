/**
 * Focus-country yearly table: ONE ROW PER YEAR with all four metric groups.
 * Every value, YoY, rank and total is backend-calculated; this component only
 * renders what GET /api/focus/yearly returns.
 */

import { Fragment } from 'react';
import { api } from '../api/client.js';
import { METRICS, metricDecimals, metricKeysForSubject, subjectLabel } from '../config/metrics.js';
import { useApi } from '../hooks/useApi.js';
import { formatRank, formatYoy } from '../utils/format.js';
import { Section, StatusBlock } from '../components/ui.jsx';
import { AnalyticalTable, MeasurementHeading } from '../components/AnalyticalTable.jsx';
import AnnualChart from '../components/charts/AnnualChart.jsx';
import ChartCard from '../components/charts/ChartCard.jsx';
import { annualSeries } from '../components/charts/chartData.js';

function MetricCell({ cell }) {
  if (!cell || !cell.available) {
    return (
      <>
        <td className="num muted" title={cell?.reason ?? 'No data'}>
          —
        </td>
        <td className="num muted">—</td>
        <td className="num muted">—</td>
      </>
    );
  }
  const display = cell.indiaValueDisplay?.formatted ?? '—';
  return (
    <>
      <td className="num" title={cell.indiaValueRaw != null ? `Raw: ${cell.indiaValueRaw} ${cell.unit ?? ''}` : undefined}>
        {cell.indiaValueRaw != null ? (
          <details className="history-value"><summary>{display}</summary><span>Exact value: {cell.indiaValueRaw}</span></details>
        ) : display}
      </td>
      <td className="num" title={cell.indiaYoYReason ?? undefined}>
        {formatYoy(cell.indiaYoY, cell.indiaYoYDisplay)}
      </td>
      <td className="num">{formatRank(cell.indiaRank, cell.total)}</td>
    </>
  );
}

export default function YearlyTable({ startYear, endYear, subject = 'gdp_per_capita', metricKey, country, focusName = country ?? 'Selected economy' }) {
  const keys = metricKeysForSubject(subject);
  const depsKey = `yearly:${startYear ?? ''}:${endYear ?? ''}:${subject}:${country}`;
  const { data, loading, error, retry } = useApi(
    (signal) => api.focusYearly({ startYear, endYear, subject, country }, { signal }),
    depsKey,
    { enabled: startYear != null && endYear != null },
  );

  const rows = data?.rows ?? [];
  const empty = !loading && !error && rows.length === 0;
  const displayName = data?.focus?.name ?? focusName;
  const selectedMetric = keys.includes(metricKey) ? metricKey : keys[0];
  const meta = METRICS[selectedMetric];
  const unit = (meta?.unitLong ?? meta?.unit ?? '') + (subject === 'gdp_per_capita' ? ' per person' : '');
  const history = rows.map(row => ({ x: row.year, value: row[selectedMetric]?.available ? row[selectedMetric].indiaValue : null }));

  return (
    <Section
      id="yearly"
      title={`${displayName} yearly data`}
      subtitle="One row per year. Values, YoY changes, ranks and totals are calculated by the backend from World Bank observations."
    >
      <StatusBlock loading={loading} error={error} empty={empty} onRetry={retry} sectionName="yearly data" />
      {!loading && !error && rows.length > 0 ? (
        <AnalyticalTable label={`${displayName} yearly data table`}>
          <table className="table table-yearly">
            <caption className="sr-only">
              {displayName} {subjectLabel(subject)} by year for all {keys.length} World Bank indicators
            </caption>
            <colgroup span={1} />
            {keys.map((key) => <colgroup key={key} span={3} />)}
            <thead>
              <tr>
                <th scope="col" rowSpan={2} className="sticky-col">
                  Year
                </th>
                {keys.map((key) => (
                  <th scope="colgroup" colSpan={3} key={key} className="metric-group">
                    <MeasurementHeading label={METRICS[key]?.title.split(' — ')[0]}
                      unit={`${METRICS[key]?.unitLong ?? METRICS[key]?.unit}${subject === 'gdp_per_capita' ? ' per person' : ''}`} />
                  </th>
                ))}
              </tr>
              <tr>
                {keys.map((key) => (
                  <Fragment key={key}>
                    <th scope="col" className="num">
                      Value
                    </th>
                    <th scope="col" className="num">
                      YoY
                    </th>
                    <th scope="col" className="num">
                      Rank
                    </th>
                  </Fragment>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.year}>
                  <th scope="row" className="sticky-col">
                    {row.year}
                  </th>
                  {keys.map((key) => (
                    <MetricCell key={key} cell={row[key]} />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </AnalyticalTable>
      ) : null}
      {!loading && !error && history.some(point => Number.isFinite(point.value)) ? (
        <ChartCard title={`${displayName} · ${meta.shortTitle}`} unit={unit}>
          <AnnualChart series={annualSeries(history, [{ key: 'value', label: meta.shortTitle }])}
            unit={unit} decimals={metricDecimals(selectedMetric)} referenceYears={[startYear, endYear]} />
        </ChartCard>
      ) : null}
      {!loading && !error && rows.length > 0 ? (
        <p className="footnote">
          Ranks read as “position among eligible countries with a valid observation for that year and indicator” — not
          “out of all countries in the world”. Expand a value for its full raw precision.
        </p>
      ) : null}
    </Section>
  );
}
