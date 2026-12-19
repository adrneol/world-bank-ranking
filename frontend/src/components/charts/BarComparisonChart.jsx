/**
 * Bar comparison chart (period totals, group values, multi-year endpoint
 * levels). Bars show backend-provided values verbatim; a null value
 * renders no bar (missing, never zero). Never used for rates that must
 * not be summed, nor for quoted levels across currencies — callers gate
 * on backend capabilities before rendering.
 *
 * Layout contract (Phase 2 R-05): explicit-height plot shell
 * (.chart-plot, CSS-driven so media queries apply) containing the Recharts
 * plot ONLY, followed by an HTML ChartLegend in normal flow for grouped
 * (A-vs-B) comparisons. The 2-series legend no longer shares the fixed plot
 * box, so it wraps below the plot on narrow screens instead of overlapping
 * axis labels. Data mapping is unchanged (toBarEntries verbatim,
 * null-preserving, no economics).
 */

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useEffect, useId, useRef, useState } from 'react';
import { plotMinWidth, toBarEntries } from './chartData.js';
import { chartTooltipStyle, CHART_COLORS, yAxisWidthFor } from './chartTheme.js';
import { formatAnnualReadout, formatTickValue, isPercentageUnit } from './chartFormat.js';
import ChartLegend from './ChartLegend.jsx';
import { AnnualPercentagePattern } from './AnnualSeriesMarker.jsx';
import { useIsNarrowChart } from '../../hooks/useMediaQuery.js';
import { SeriesFocusControl } from './ChartControls.jsx';

export default function BarComparisonChart({ entries = [], series = null, unit = null, decimals = 0, formatTooltip = null, tickUnit = unit, height = null, scrollable = false }) {
  const narrow = useIsNarrowChart();
  const pattern = useId();
  const chart = useRef(null);
  const [dismissed, setDismissed] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [focusChoice, setFocusChoice] = useState('all');
  const inspectionKey = JSON.stringify([entries, series, unit]);
  useEffect(() => {
    const outside = event => {
      if (!event.composedPath?.().includes(chart.current) && !chart.current?.contains(event.target)) {
        setDismissed(true); setPinned(false);
      }
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);
  useEffect(() => { setDismissed(true); setPinned(false); }, [inspectionKey]);
  const dismiss = () => {
    setDismissed(true);
    setPinned(false);
    chart.current?.querySelector('[tabindex="0"]')?.focus({ preventScroll: true });
  };
  // Two shapes: single-series entries [{name, value}] or grouped rows
  // [{x, a, b}] with series [{key, label}] for A-vs-B comparisons.
  const isGrouped = Array.isArray(series) && series.length > 0;
  const focused = isGrouped && series.some(item => item.key === focusChoice) ? focusChoice : 'all';
  const single = isGrouped ? [] : toBarEntries(entries);
  const rows = isGrouped ? entries : single;
  if (rows.length === 0) return null;
  const fills = [CHART_COLORS.primary, CHART_COLORS.secondary, CHART_COLORS.tertiary];
  const percentage = isPercentageUnit(unit);
  const fillFor = index => percentage ? `url(#${pattern}-${index % fills.length})` : fills[index % fills.length];
  const legendItems = isGrouped
    ? series.flatMap((s, i) => focused === 'all' || focused === s.key ? [{ label: s.label ?? s.key, color: fills[i % fills.length], percentage }] : [])
    : null;
  return (
    <>
      {isGrouped ? <SeriesFocusControl series={series} value={focused} onChange={setFocusChoice} /> : null}
      <div ref={chart} data-inspection={pinned ? 'pinned' : 'hover'} data-dismissed={dismissed} onClick={event => { if (!event.target.closest('button')) { setDismissed(false); setPinned(true); } }} onPointerMove={event => { if (event.pointerType === 'mouse' && !pinned && !event.target.closest('button')) setDismissed(false); }}
        onPointerLeave={event => { if (event.pointerType === 'mouse' && !pinned) setDismissed(true); }}
        onKeyDown={event => { if (event.key === 'Escape') { setDismissed(true); setPinned(false); } else if (event.key.startsWith('Arrow')) setDismissed(false); }}
        className={scrollable ? 'chart-plot-scroll' : undefined} role={scrollable ? 'region' : undefined} aria-label={scrollable ? 'Scrollable chart plot' : undefined} tabIndex={scrollable ? 0 : undefined}>
      <div className={`chart-plot${scrollable ? ' chart-plot-wide' : ''}`} style={{ ...(Number.isFinite(height) ? { height } : {}), ...(scrollable ? { '--chart-min-width': `${plotMinWidth(rows.length)}px` } : {}) }}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows} margin={{ top: 8, right: 12, bottom: 4, left: 4 }} barCategoryGap="28%">
            {percentage ? <defs>{fills.slice(0, isGrouped ? series.length : 1).map((color, index) => (
              <AnnualPercentagePattern key={color} color={color} id={`${pattern}-${index}`} />
            ))}</defs> : null}
            <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
            <XAxis
              dataKey={isGrouped ? 'x' : 'name'}
              tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
              tickLine={false}
              interval={rows.length > 40 ? Math.ceil(rows.length / 30) - 1 : rows.length > 4 && !scrollable ? "preserveStartEnd" : 0}
              angle={scrollable ? 0 : rows.length > 8 ? -28 : 0}
              textAnchor={scrollable ? 'middle' : rows.length > 8 ? 'end' : 'middle'}
              height={scrollable ? 30 : rows.length > 8 ? 52 : 30}
            />
            <YAxis
              width={yAxisWidthFor(unit, narrow)}
              domain={[(minimum) => Math.min(0, minimum), (maximum) => Math.max(0, maximum)]}
              tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
              tickFormatter={(v) => formatTickValue(v, decimals, percentage ? unit : tickUnit)}
              label={unit ? { value: unit, angle: -90, position: 'insideLeft', fontSize: 11, fill: CHART_COLORS.muted } : undefined}
            />
            <Tooltip
              cursor={{ fill: CHART_COLORS.muted, fillOpacity: 0.08 }}
              filterNull={false}
              trigger={pinned ? 'click' : 'hover'}
              active={dismissed ? false : undefined}
              wrapperStyle={{ pointerEvents: 'auto' }}
              content={({ active, label, payload }) => active && payload?.length ? <div className="period-tooltip" style={chartTooltipStyle}>
                <strong>{label}</strong><button type="button" aria-label="Close chart values" onClick={dismiss}>×</button>
                <dl>{payload.map(item => <div key={item.dataKey}><dt>{item.name}</dt><dd>{formatTooltip ? formatTooltip(item.value) : formatAnnualReadout(item.value, unit, decimals)}</dd></div>)}</dl>
              </div> : null}
              contentStyle={chartTooltipStyle}
            />
            {isGrouped
              ? series.map((s, i) => (focused === 'all' || focused === s.key) ? (
                <Bar key={s.key} dataKey={s.key} name={s.label ?? s.key} fill={fillFor(i)} maxBarSize={scrollable ? 32 : 44} isAnimationActive={false} />
              ) : null)
              : (
                <Bar dataKey="value" name="Value" fill={fillFor(0)} maxBarSize={64} isAnimationActive={false} />
              )}
          </BarChart>
        </ResponsiveContainer>
      </div>
      </div>
      {scrollable ? <p className="chart-scroll-note">Scroll the plot to see more years.</p> : null}
      <ChartLegend type="bar" items={legendItems} />
    </>
  );
}
