import { useResearchPreference } from '../../hooks/researchPreferences.js';
import { useState } from 'react';
import { alignSeries, annualSeries, scaleDetailFor } from './chartData.js';
import { AnnualRangeControl, ChartTypeToggle, SegmentedControl, SeriesFocusControl } from './ChartControls.jsx';
import AnnualSeriesMarker from './AnnualSeriesMarker.jsx';
import BarComparisonChart from './BarComparisonChart.jsx';
import UnifiedAnnualPlot from './UnifiedAnnualPlot.jsx';
import { seriesColor } from './annualGeometry.js';
import { isPercentageUnit } from './chartFormat.js';
import { ChartDataFallback } from '../ui.jsx';

export default function AnnualChart({
  series, unit, decimals, zeroLine = false, chartType, onChartType, initialType = 'line',
  showTypeControl = true, referenceYears,
}) {
  const scope=`annual:${unit}:${(series??[]).map(item=>item.label).join('|')}`;
  const [choice, setChoice] = useResearchPreference(scope+':type',initialType);
  const [scaleChoice, setScaleChoice] = useResearchPreference(scope+':scale','linear');
  const [domainMode, setDomainMode] = useResearchPreference(scope+':axes','auto');
  const [focusChoice, setFocusChoice] = useResearchPreference(scope+':focus','all');
  const type = chartType ?? choice;
  const aligned = alignSeries(series);
  const years = aligned.rows.map((row) => row.x);
  const percentage = isPercentageUnit(unit);
  const plotSeries = aligned.keys.map((key, index) => ({
    id: series[index].id ?? key, label: aligned.labels[index], primary: index === 0,
    color: seriesColor(index), colorIndex: index, percentage, values: aligned.rows.map((row) => row[key]),
  }));
  const focused = plotSeries.find(item => item.id === focusChoice);
  const visibleSeries = focused ? [focused] : plotSeries;
  const region = { id: 'main', unit, decimals, zeroLine, series: visibleSeries };
  const scaleDetail = scaleDetailFor(aligned.rows, aligned.keys);
  const supportedScale = scaleDetail === 'log' ? zeroLine ? 'symlog' : 'log' : scaleDetail === 'signed-detail' ? 'symlog' : null;
  const scale = type === 'line' && scaleChoice === supportedScale ? supportedScale : 'linear';
  return (
    <>
      <div className="annual-toolbar">
        {showTypeControl ? <ChartTypeToggle value={type} onChange={onChartType ?? setChoice} /> : null}
        <AnnualRangeControl value={domainMode} onChange={setDomainMode} />
        <SeriesFocusControl series={plotSeries.map(item => ({ key: item.id, label: item.label }))}
          value={focused?.id ?? 'all'} onChange={setFocusChoice} />
      </div>
      {supportedScale && type === 'line' ? (
        <div className="history-scale"><span>Vertical scale</span>
          <SegmentedControl label="Vertical scale" value={scale} onChange={setScaleChoice}
            options={[[ 'linear', 'Linear' ], [supportedScale, supportedScale === 'log' ? 'Logarithmic' : 'Signed logarithmic']]} />
        </div>
      ) : null}
      {scale === 'log' ? <p className="chart-note">Logarithmic axis. Equal distances show equal ratios.</p> : null}
      {scale === 'symlog' ? <p className="chart-note">Signed logarithmic axis. Zero and both signs stay visible.
        The scale compresses large magnitudes. Tooltips and tables give the original amounts.</p> : null}
      {plotSeries.length > 1 ? <ul className="annual-legend" aria-label="Chart legend">
        {visibleSeries.map((item) => <li key={item.id}><AnnualSeriesMarker type={type} {...item} />{item.label}</li>)}
      </ul> : null}
      <UnifiedAnnualPlot years={years} regions={[region]} type={type} scale={scale} domainMode={domainMode}
        label="Scrollable chart plot" referenceYears={referenceYears} />
      {(scaleDetail && scale === 'linear') ? (
        <details className="chart-scale-detail">
          <summary>Inspect values on a closer scale</summary>
          <p className="chart-note">The annual evidence table provides exact amounts. Use the scale control in Line mode when a logarithmic option is available.</p>
        </details>
      ) : null}
    </>
  );
}

/** Existing annual Movement charts reuse the same line/bar presentation. */
export function AnnualOrCategoricalChart({ entries: selectedEntries, annualPoints, series, ...format }) {
  const [detail, setDetail] = useState('period');
  const hasAnnual = annualPoints?.some(point => Number.isFinite(point.value) || Number.isFinite(point.benchmark));
  const running = hasAnnual && annualPoints[0].referenceYear != null;
  const annual = hasAnnual && (!running || detail === 'annual');
  const viewControl = running ? <>
    <SegmentedControl label="Chart period view" value={detail} onChange={setDetail}
      options={[[ 'period', 'Selected periods' ], ['annual', 'Annual trajectory']]} />
    {annual ? <p className="chart-note">Running results from {annualPoints[0].referenceYear} to each plotted year. {annualPoints[0].boundary === 'inclusive' ? 'Both boundary years are included.' : annualPoints[0].boundary === 'start_excluded' ? 'The start year is excluded.' : 'Each point compares the same starting observation with its ending observation.'} The last point represents the overall selected period.</p> : null}
  </> : null;
  const entries = annual ? annualPoints.map(({ year, value, benchmark }) => ({
    x: year, value, focus: value, benchmark,
  })) : selectedEntries;
  const years = entries.map((row) => String(row.x ?? row.name));
  if (years.length < 2 || years.some((year) => !/^\d{4}$/.test(year)) || new Set(years).size !== years.length) {
    return <>
      {viewControl}
      <BarComparisonChart entries={entries} series={series} {...format} />
      <ChartDataFallback label="plotted period values" className="period-chart-evidence" columns={[{ header: 'Period' }, ...(series?.length ? series : [{ key: 'value', label: 'Value' }]).map(item => ({ header: item.label, unit: format.unit }))]}
        rows={entries.map(row => [String(row.x ?? row.name), ...(series?.length ? series : [{ key: 'value' }]).map(item => row[item.key] == null ? '—' : String(row[item.key]))])} />
    </>;
  }
  const measures = series?.length ? series : [{ key: 'value', label: 'Value' }];
  const plots = annualSeries(entries, measures);
  const peerCounts = annual && annualPoints.some(point => Number.isInteger(point.peerCount))
    ? new Map(annualPoints.map(point => [point.year, point.peerCount])) : null;
  return (
    <>
      {viewControl}
      <AnnualChart series={plots} zeroLine={annual && isPercentageUnit(format.unit)} {...format}
        referenceYears={format.referenceYears ?? (running ? selectedEntries.flatMap(row => String(row.x ?? row.name).match(/\d{4}/g) ?? []) : undefined)} />
      <ChartDataFallback label="plotted annual values"
        columns={[{ header: 'Year' }, ...measures.map(({ label }) => ({ header: label, unit: format.unit })),
          ...(peerCounts ? [{ header: 'Peers with valid data' }] : [])]}
        rows={plots[0].points.map(({ x }, index) => [String(x),
          ...plots.map(({ points }) => points[index].y == null ? '—' : String(points[index].y)),
          ...(peerCounts ? [peerCounts.get(x) ?? '—'] : [])])} />
    </>
  );
}
