import { AnalyticalTable } from './AnalyticalTable.jsx';
import ChartCard from './charts/ChartCard.jsx';
import ChartLegend from './charts/ChartLegend.jsx';
import UnifiedAnnualPlot from './charts/UnifiedAnnualPlot.jsx';
import { isPercentageUnit } from './charts/chartFormat.js';
import { CHART_COLORS } from './charts/chartTheme.js';

export function RankingContextChart({ rows, country, unit, decimals, valueKey, year, denominator }) {
  if (!rows?.length) return null;
  const categories = rows.map(row => `#${row.rank} ${row.iso3}`);
  const percentage = isPercentageUnit(unit);
  const series = [
    { id: 'focus', label: country, color: CHART_COLORS.primary, percentage,
      values: rows.map(row => row.isFocus ? row[valueKey] : null) },
    { id: 'peers', label: 'Rank neighbors', color: CHART_COLORS.secondary, percentage,
      values: rows.map(row => row.isFocus ? null : row[valueKey]) },
  ];
  return <ChartCard title={`${country} and rank neighbors · ${year}`} unit={unit}>
    <UnifiedAnnualPlot categories={categories} regions={[{ id: 'ranks', unit, decimals, series }]}
      type="bar" domainMode="fixed" height={230} label="Scrollable rank context plot" />
    <ChartLegend type="bar" items={series} />
    <p className="footnote">Positions use the full ranking of {denominator} economies.</p>
  </ChartCard>;
}

export function RankingTable({ label, children }) {
  return <AnalyticalTable label={label} className="ranking-evidence" freezeYear={false}>{children}</AnalyticalTable>;
}

export function RankedObservation({ display, exact }) {
  if (exact == null) return display ?? '—';
  if (display == null || String(display) === String(exact)) return exact;
  return <details className="rank-observation">
    <summary>{display}</summary>
    <span>Exact observation <span className="mono">{exact}</span></span>
  </details>;
}

export function RankingSummary({ country, rank, denominator, denominatorLabel, value, previous, current }) {
  return <dl className="ranking-summary">
    <div><dt>{country || 'Selected economy'}</dt><dd>{value ?? 'Unavailable'}</dd></div>
    <div><dt>Position</dt><dd>{rank != null ? `#${rank}` : '—'}</dd></div>
    <div><dt>{denominatorLabel}</dt><dd>{denominator ?? '—'}</dd></div>
    {previous != null ? <div><dt>Previous observation</dt><dd>{previous}</dd></div> : null}
    {current != null ? <div><dt>Current observation</dt><dd>{current}</dd></div> : null}
  </dl>;
}
