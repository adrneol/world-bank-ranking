import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useResearchPreference } from '../../hooks/researchPreferences.js';
import { useIsNarrowChart } from '../../hooks/useMediaQuery.js';
import { annualGeometry, barAxes, barCenter, plotInsets, valueAxis, visibleSegments, visibleValues } from './annualGeometry.js';
import { formatAnnualReadout, formatTickValue, isPercentageUnit } from './chartFormat.js';
import AnnualSeriesMarker, { AnnualPercentagePattern } from './AnnualSeriesMarker.jsx';
import { annualStroke } from './chartTheme.js';

const EMPTY_YEARS = [];

function exact(value) {
  return value.toLocaleString('en-US', { maximumSignificantDigits: 21 });
}

function tickLabels(plot) {
  const { ticks } = plot.axis;
  const suffix = isPercentageUnit(plot.unit) ? '%' : '';
  for (let precision = 1; precision <= 5; precision += 1) {
    const labels = ticks.map(tick => formatTickValue(tick, plot.decimals, plot.unit, { precision }));
    if (new Set(labels).size === labels.length && labels.every(label => label.length <= 9)) return { labels };
  }
  // For exceptional magnitudes use a disclosed common multiplier. This also
  // avoids an overflowing offset when the axis spans both finite extremes.
  const magnitude = Math.max(...ticks.map(Math.abs));
  const multiplier = 10 ** Math.max(-323, Math.floor(Math.log10(magnitude)));
  if (Number.isFinite(multiplier) && multiplier > 0) {
    for (let precision = 1; precision <= 5; precision += 1) {
      const labels = ticks.map(tick => (tick / multiplier).toLocaleString('en-US', { maximumFractionDigits: precision, useGrouping: false }));
      if (new Set(labels).size === labels.length && labels.every(label => label.length <= 8)) {
        return { labels, multiplier: formatTickValue(multiplier, 0, null, { scientific: true, precision: 0 }).replace(/^1/, '') };
      }
    }
  }
  // If full labels cannot fit, the rail labels bounds relative to a stated
  // reference. The tooltip, evidence and bounds disclosure stay in raw units.
  const reference = plot.axis.ticks[0];
  const offsets = plot.axis.ticks.map((tick) => tick === reference ? '0' + suffix : formatTickValue(tick - reference, 0, plot.unit, { precision: 2 }));
  return { labels: offsets, offset: true };
}

function AxisRail({ plot, height, side }) {
  const { labels, offset, multiplier } = tickLabels(plot);
  return (
    <div className={'annual-axis-rail annual-axis-' + side} aria-hidden="true">
      <div className="annual-axis-region" style={{ height }}>
        <span className="annual-axis-unit">{plot.unit}{multiplier ? ` · ${multiplier}` : ''}{offset ? ' · offset from first tick' : ''}</span>
        <svg width="100%" height={height}>
          {plot.axis.ticks.map((tick, index) => (
            <text key={tick} x={side === 'left' ? '94%' : '6%'} y={plot.axis.y(tick)}
              textAnchor={side === 'left' ? 'end' : 'start'} dominantBaseline="central">
              <title>{exact(tick)}</title>{labels[index]}
            </text>
          ))}
        </svg>
      </div>
    </div>
  );
}

function PlotMarks({ plot, geometry, selected, from, to }) {
  const { series, axis } = plot;
  const patternPrefix = useId();
  const first = Math.max(0, Math.floor(from / geometry.step));
  const end = Math.ceil(to / geometry.step);
  return series.map((item, slot) => {
    const { color, percentage } = item;
    const pattern = `${patternPrefix}-${slot}`;
    const visible = item.values.slice(first, end);
    return <Fragment key={item.id}>
      {item.bars && percentage ? <defs><AnnualPercentagePattern id={pattern} color={color} /></defs> : null}
      <g data-series-id={item.id} data-axis={plot.id}>
        {item.bars ? visible.map((value, offset) => {
          if (!Number.isFinite(value)) return null;
          const index = first + offset;
          const center = barCenter(geometry, index, item.barSlot, item.barCount);
          const left = center - geometry.barWidth / 2;
          if (left > to || left + geometry.barWidth < from) return null;
          const baseline = axis.y(0);
          const top = axis.y(value);
          return <rect key={index} data-index={index} x={left} y={Math.min(baseline, top)} width={geometry.barWidth}
            height={Math.abs(top - baseline)} fill={percentage ? `url(#${pattern})` : color} />;
        }) : <>
          <path d={visibleSegments(item.values, geometry.x, from, to, plot.mode)
            .map(([x1, a, x2, b], index, segments) => {
              const previous = segments[index - 1];
              const joined = previous?.[2] === x1 && previous?.[3] === a;
              return (joined ? '' : 'M' + x1 + ',' + axis.y(a)) + 'L' + x2 + ',' + axis.y(b);
            }).join(' ')}
            stroke={color} fill="none" strokeLinejoin="round" {...annualStroke(item)} />
          {visible.map((value, offset) => {
            const index = first + offset;
            return Number.isFinite(value) && geometry.x(index) + 4 >= from && geometry.x(index) - 4 <= to &&
              (index === selected || (!Number.isFinite(item.values[index - 1]) && !Number.isFinite(item.values[index + 1]))) ? (
              <circle key={index} data-index={index} cx={geometry.x(index)} cy={axis.y(value)} r={index === selected ? 3.4 : 2.2} fill={color} />
            ) : null;
          })}
        </>}
      </g>
    </Fragment>;
  });
}

export default function UnifiedAnnualPlot({ years, categories, regions, type = 'line', scale = 'linear',
  label = 'Annual observations', domainMode = 'auto', referenceYears = EMPTY_YEARS, height: plotHeight }) {
  const labels = categories ?? years;
  const categorical = categories != null;
  const hasPlot = labels.length > 0 && regions.length > 0;
  const narrow = useIsNarrowChart();
  const scroller = useRef(null);
  const layout = useRef(null);
  const frame = useRef(null);
  const previousGeometry = useRef(null);
  const hint = useId();
  const axisKey = useId();
  const clipId = useId();
  const [viewport, setViewport] = useState(0);
  const [scroll, setScroll] = useState(0);
  const scrollKey = useMemo(() => 'plot:' + JSON.stringify(regions.map(region =>
    [region.unit, region.series.map(item => [item.id, item.label])])) + ':scroll', [regions]);
  const [rememberedScroll, setRememberedScroll] = useResearchPreference(scrollKey, 0);
  const position = useRef(rememberedScroll);
  const [active, setActive] = useState(null);
  const [inspection, setInspection] = useState(null);
  const gesture = useRef(null);
  const ignoreClickUntil = useRef(0);
  const height = plotHeight ?? (narrow ? 264 : 350);
  const references = useMemo(() => new Set(referenceYears.map(Number)), [referenceYears]);
  const isReference = year => references.has(Number(year));
  const selectionKey = useMemo(() => JSON.stringify([type, scale, domainMode, labels,
    regions.map(region => [region.unit, region.series.map(item => [item.id, item.label, item.values])])]),
  [type, scale, domainMode, labels, regions]);
  useEffect(() => {
    setActive(null);
    setInspection(null);
  }, [selectionKey]);
  useEffect(() => {
    if (inspection !== 'selected' && inspection !== 'keyboard') return undefined;
    const dismissOutside = event => {
      if (!event.composedPath?.().includes(layout.current) && !layout.current?.contains(event.target)) { setActive(null); setInspection(null); }
    };
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, [inspection]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!hasPlot || !element) return undefined;
    element.scrollLeft = position.current;
    const measure = () => { setViewport(element.clientWidth); setScroll(element.scrollLeft); };
    measure();
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasPlot]);
  useEffect(() => () => {
    if (frame.current != null) {
      cancelAnimationFrame(frame.current);
      frame.current = null;
    }
  }, [hasPlot]);
  // Remember the local viewport when leaving the chart, without notifying the
  // workspace's preference subscribers for every frame of a scroll gesture.
  useEffect(() => {
    const initial = position.current;
    return () => { if (position.current !== initial) setRememberedScroll(position.current); };
  }, [setRememberedScroll]);

  const maxGroup = regions.reduce((count, region) => count + region.series.length, 0);
  const geometry = useMemo(() => annualGeometry(labels.length, maxGroup, type, viewport, categorical),
    [labels.length, maxGroup, type, viewport, categorical]);
  const { step } = geometry;
  useLayoutEffect(() => {
    const previous = previousGeometry.current;
    previousGeometry.current = { type, step };
    const node = scroller.current;
    if (previous && previous.type !== type && previous.step > 0 && node) {
      const anchor = active == null ? -1 : (active + 0.5) * previous.step - scroll;
      const selectedInView = anchor >= 0 && anchor <= viewport;
      if (!scroll && (!selectedInView || (active + 0.5) * step <= viewport)) return;
      const offset = selectedInView ? anchor : viewport / 2;
      node.scrollLeft = (scroll + offset) * step / previous.step - offset;
      setScroll(node.scrollLeft);
    }
  }, [type, step, scroll, viewport, active]);
  const viewLeft = Math.min(scroll, Math.max(0, geometry.width - viewport));
  const viewRight = viewport ? Math.min(geometry.width, viewLeft + viewport) : geometry.width;
  // Avoid presenting a clipped suffix as a different year or rank. The edge
  // slot, its marks and its guide remain available for inspection.
  const tickInset = Math.min(step / 2, categorical ? 29 : 12);
  // During scroll, reuse the fixed domain and batch visible-window work to a frame.
  const domainLeft = domainMode === 'fixed' ? 0 : viewLeft;
  const domainRight = domainMode === 'fixed' ? geometry.width : viewRight;
  const bars = type === 'bar';
  const groups = useMemo(() => {
    let slot = 0;
    return regions.map((region) => {
      const all = region.series.flatMap((item) => item.values).filter(Number.isFinite);
      const mode = !bars && (scale === 'symlog' || (!region.zeroLine && scale === 'log' && all.length && all.every(value => value > 0)))
        ? scale : 'linear';
      const series = region.series.map((item) => ({ ...item, bars, barSlot: slot++, barCount: maxGroup }));
      return { ...region, series, mode, all };
    });
  }, [regions, bars, scale, maxGroup]);
  const plots = useMemo(() => {
    const windowed = groups.map(group => {
      const visible = domainMode === 'auto' ? visibleValues(group.series, geometry, domainLeft, domainRight, group.mode) : group.all;
      return { ...group, values: visible.length ? visible : group.all };
    });
    const axes = bars ? barAxes(windowed.map(group => group.values), height) : windowed.map(group =>
      valueAxis(group.values, height, { includeZero: group.zeroLine, mode: group.mode }));
    return windowed.map((group, index) => ({ ...group, axis: axes[index] }));
  }, [groups, bars, domainMode, domainLeft, domainRight, geometry, height]);
  if (!hasPlot) return null;

  const mixed = plots.length === 2 && !isPercentageUnit(plots[0].unit) && isPercentageUnit(plots[1].unit);
  const selected = active == null ? null : Math.min(active, labels.length - 1);
  const visibleX = selected == null ? null : geometry.x(selected) - viewLeft;
  const selectedSlotVisible = visibleX != null && visibleX + geometry.step / 2 >= 0 && visibleX - geometry.step / 2 <= viewport;
  const readout = selected == null ? [] : plots.flatMap((plot) => plot.series
    .filter(series => !categorical || Number.isFinite(series.values[selected])).map((series) => ({
    ...series, display: formatAnnualReadout(series.values[selected], series.unit ?? plot.unit, series.decimals ?? plot.decimals),
  })));
  const reference = plots.find(plot => plot.zeroLine) ?? plots[0];
  const zeroAxes = bars ? [plots[0]] : reference.axis.lo <= 0 && reference.axis.hi >= 0 ? [reference] : [];
  const choose = (index) => setActive(Math.min(labels.length - 1, Math.max(0, index)));
  const onKeyDown = (event) => {
    if (event.key === 'Escape') { setActive(null); setInspection(null); return; }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? labels.length - 1 :
      Math.min(labels.length - 1, Math.max(0, (selected ?? Math.floor(viewLeft / geometry.step)) +
        (event.key === 'ArrowRight' ? 1 : -1)));
    setInspection('keyboard');
    choose(next);
    const node = scroller.current;
    const x = geometry.x(next);
    if (x < node.scrollLeft || x > node.scrollLeft + node.clientWidth) node.scrollLeft = x - node.clientWidth / 2;
  };
  const pointAt = (event, input) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setInspection(input);
    if (scroller.current) setScroll(scroller.current.scrollLeft);
    choose(Math.floor((event.clientX - rect.left) / geometry.step));
  };
  const startTouch = event => {
    if (event.pointerType === 'mouse') return;
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, scroll: scroller.current?.scrollLeft ?? 0 };
  };
  const endTouch = event => {
    const start = gesture.current;
    gesture.current = null;
    if (!start || start.id !== event.pointerId) return;
    ignoreClickUntil.current = Date.now() + 500;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 8 &&
      Math.abs((scroller.current?.scrollLeft ?? 0) - start.scroll) < 2) pointAt(event, 'selected');
  };
  const onScroll = () => {
    position.current = scroller.current.scrollLeft;
    if (frame.current != null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setScroll(position.current);
    });
  };

  return <div ref={layout} className={'annual-plot-layout' + (plots[1] ? ' has-right-axis' : '')}>
    <div className="annual-plot-instructions">
      <p id={hint}>{!categorical && (domainMode === 'auto' ? 'Auto scales to visible years. Use Fixed to compare slopes across windows. ' : 'Fixed scales to the selected period. ')}
        <span>Scroll or use arrow keys to inspect {categorical ? 'ranks' : 'years'}.</span></p>
      {viewport > 0 && geometry.width > viewport + 1 ? <div className="timeline-navigation" role="group" aria-label="Timeline navigation">
        <button type="button" className="btn btn-secondary" aria-label={categorical ? 'Previous ranks' : 'Earlier years'} disabled={viewLeft <= 1}
          onClick={() => scroller.current.scrollBy({ left: -Math.max(step, viewport - step) })}>←</button>
        <button type="button" className="btn btn-secondary" aria-label={categorical ? 'Next ranks' : 'Later years'} disabled={viewRight >= geometry.width - 1}
          onClick={() => scroller.current.scrollBy({ left: Math.max(step, viewport - step) })}>→</button>
      </div> : null}
    </div>
    <AxisRail plot={plots[0]} height={height} side="left" />
    <div className="annual-plot-center">
      <div className="annual-plot-scroll" role="region" aria-label={label} aria-describedby={mixed ? `${hint} ${axisKey}` : hint}
        tabIndex={0} ref={scroller} onKeyDown={onKeyDown} onScroll={onScroll}>
        <div className="annual-plot-strip" style={{ width: geometry.width }}
          onPointerDown={startTouch} onPointerUp={endTouch}
          onPointerCancel={() => { gesture.current = null; ignoreClickUntil.current = Date.now() + 500; }}
          onPointerMove={(event) => { if (event.pointerType === 'mouse' && inspection !== 'selected') pointAt(event, 'hover'); }}
          onClick={(event) => { if (Date.now() >= ignoreClickUntil.current) pointAt(event, 'selected'); }}
          onPointerLeave={() => { if (inspection === 'hover') setActive(null); }}>
          <svg className="annual-region-svg" width={geometry.width} height={height} aria-hidden="true">
            <defs><clipPath id={clipId}><rect width={geometry.width} height={height} /></clipPath></defs>
            {plots[0].axis.ticks.filter(tick => tick !== 0 || !zeroAxes.includes(plots[0])).map((tick) => <line className="annual-grid-line" key={tick}
              x1={0} x2={geometry.width} y1={plots[0].axis.y(tick)} y2={plots[0].axis.y(tick)} />)}
            {zeroAxes.map((plot) => (
              <line key={plot.id} className="annual-zero-line" data-axis={bars && plots[1] ? 'shared' : plot.id}
                x1={0} x2={geometry.width} y1={plot.axis.y(0)} y2={plot.axis.y(0)} />
            ))}
            {labels.map((year, index) => isReference(year) && index !== selected ? (
              <line key={year} className="annual-cursor annual-reference" data-year={year}
                x1={geometry.x(index)} x2={geometry.x(index)} y1={0} y2={height} />
            ) : null)}
            {selected != null ? <line className="annual-cursor" data-slot={labels[selected]} x1={geometry.x(selected)} x2={geometry.x(selected)}
              y1={0} y2={height} /> : null}
            <g clipPath={'url(#' + clipId + ')'}>
              {plots.map((plot) => <PlotMarks key={plot.id} plot={plot} geometry={geometry}
                selected={selected} from={viewLeft} to={viewRight} />)}
            </g>
          </svg>
          <svg className="annual-timeline" width={geometry.width} height={plotInsets.timeline} aria-hidden="true">
            {labels.map((year, index) => {
              const reference = isReference(year);
              const showTick = (index % geometry.tickEvery === 0 || index === labels.length - 1) &&
                !(narrow && (isReference(labels[index - 1]) || isReference(labels[index + 1])));
              if (!reference && !showTick) return null;
              const x = geometry.x(index);
              const clipped = x < viewLeft + tickInset || x > viewRight - tickInset;
              return <text key={year} className={reference ? 'annual-reference-year' : undefined}
                visibility={clipped ? 'hidden' : undefined} x={x} y={18} textAnchor="middle">{year}</text>;
            })}
          </svg>
        </div>
      </div>
    </div>
    {plots[1] ? <AxisRail plot={plots[1]} height={height} side="right" /> : null}
    {selectedSlotVisible ? (
      <div className="annual-tooltip" data-side={visibleX < viewport / 2 ? 'end' : 'start'}
        data-pinned={inspection !== 'hover'}
        role={inspection === 'hover' ? undefined : 'status'}>
        <strong>{labels[selected]}</strong>
        {inspection !== 'hover' ? <button type="button" className="tooltip-close" aria-label="Close chart values"
          onClick={() => { setActive(null); setInspection(null); scroller.current?.focus({ preventScroll: true }); }}>×</button> : null}
        <dl>{readout.map((item) => <div key={item.id} style={{ '--series-color': item.color }}>
          <dt>{item.label}</dt><dd>{item.display}</dd>
        </div>)}</dl>
      </div>
    ) : null}
    {mixed ? <p className="annual-axis-key" id={axisKey}>
      <span><AnnualSeriesMarker type={type} />{bars ? 'Solid bars' : 'Solid lines'} = Values · Left axis</span>
      <span><AnnualSeriesMarker type={type} percentage />{bars ? 'Patterned bars' : 'Dashed lines'} = Annual % · Right axis</span>
    </p> : null}
    <details className="annual-axis-bounds">
      <summary>Axis bounds</summary>
      <ul>{plots.map((plot, index) => <li key={plot.id}>{index ? 'Right' : 'Left'} axis · {plot.unit}:
        {' '}{exact(plot.axis.lo)} to {exact(plot.axis.hi)}</li>)}</ul>
    </details>
  </div>;
}
