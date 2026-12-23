/**
 * Guide workspace: a compact visual walkthrough of each analytical
 * workspace. Static and illustrative only — controls shown are inert
 * replicas of the real workspace controls, no result is calculated and
 * no API request is made. "Try this analysis" opens the real workspace,
 * with the example selections applied when a preset is supplied.
 * Formulas and eligibility rules stay in Methodology.
 */

import { useState } from 'react';
import EditorialLink from '../components/EditorialLink.jsx';
import { SearchableSelect } from '../components/controls.jsx';
import { Section } from '../components/ui.jsx';

export const GUIDE_CHAPTERS = Object.freeze([
  Object.freeze({ id: 'getting-started', label: 'Getting started', view: 'overview' }),
  Object.freeze({ id: 'overview', label: 'Overview', view: 'overview' }),
  Object.freeze({ id: 'movement', label: 'Movement', view: 'movement' }),
  Object.freeze({ id: 'compare', label: 'Compare', view: 'compare' }),
  Object.freeze({ id: 'data', label: 'Data', view: 'data' }),
  Object.freeze({ id: 'rank', label: 'Rank', view: 'rank' }),
  Object.freeze({ id: 'yoy', label: 'YoY', view: 'yoy' }),
]);

export const GUIDE_CHAPTER_IDS = Object.freeze(GUIDE_CHAPTERS.map((c) => c.id));

export function isGuideChapter(value) {
  return GUIDE_CHAPTER_IDS.includes(value);
}

/** Inert summary of an example selection, styled like a workspace control. */
function ControlFace({ label, value, hint }) {
  return (
    <div className="guide-control">
      <span className="field-label">{label}</span>
      <span className="guide-control-face">
        <span className="guide-control-value">{value}</span>
      </span>
      {hint ? <span className="guide-control-hint">{hint}</span> : null}
    </div>
  );
}

function DemoNote() {
  return <p className="guide-demo-note">Illustration of the workspace controls — no live result is calculated here.</p>;
}

function UseCases({ label, options, value, onChange }) {
  return (
    <div className="segmented guide-usecases" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          className={value === option.id ? 'segmented-tab segmented-tab-active' : 'segmented-tab'}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function TryButton({ view, preset = null, onOpenView, onOpenPreset, children = 'Try this analysis' }) {
  return (
    <p className="guide-try">
      <EditorialLink
        href={`/${view}/`}
        onNavigate={() => {
          if (preset && onOpenPreset) onOpenPreset(view, preset);
          else onOpenView?.(view);
        }}
      >
        {children} <span aria-hidden="true">→</span>
      </EditorialLink>
    </p>
  );
}

function Caveats({ children }) {
  return (
    <details className="guide-caveats">
      <summary>Details &amp; caveats</summary>
      <div className="guide-caveats-body">{children}</div>
    </details>
  );
}

function ChapterHead({ title, purpose }) {
  return (
    <>
      <h3 className="guide-chapter-title" id="guide-chapter-heading">{title}</h3>
      <p className="guide-purpose">{purpose}</p>
    </>
  );
}

const WORKSPACE_CHOICES = Object.freeze([
  ['Explore an economy’s history', 'overview', 'Overview'],
  ['Compare historical periods', 'movement', 'Movement'],
  ['Compare two economies', 'compare', 'Compare'],
  ['Inspect annual observations', 'data', 'Data'],
  ['Investigate economic positioning', 'rank', 'Rank'],
  ['See who grew fastest this year', 'yoy', 'YoY'],
]);

function GettingStartedChapter({ country, onOpenView }) {
  return (
    <>
      <ChapterHead
        title="Getting started"
        purpose="Every analysis starts with an economy, a metric and a year — then pick the workspace that matches your question."
      />
      <div className="guide-demo">
        <div className="guide-controls">
          <ControlFace label="Focus country" value={country.name} />
          <ControlFace label="Metric" value="Total GDP — constant 2015 US$" />
          <ControlFace label="Year" value="Latest available" />
        </div>
        <DemoNote />
      </div>
      <p className="guide-types">
        <span><strong>Value</strong> — how large</span>
        <span><strong>Growth</strong> — how fast</span>
        <span><strong>Ranking</strong> — where it stands</span>
      </p>
      <ul className="guide-chooser">
        {WORKSPACE_CHOICES.map(([question, view, label]) => (
          <li key={view}>
            <button type="button" className="guide-chooser-row" onClick={() => onOpenView?.(view)}>
              <span>{question}</span>
              <span className="guide-chooser-target">{label} <span aria-hidden="true">→</span></span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function OverviewChapter({ country, onOpenView, onOpenPreset }) {
  const [representation, setRepresentation] = useState('value');
  const axis = {
    value: ['Annual level · constant 2015 US$', 'The level path shows economic size over time.'],
    growth: ['Annual % change vs previous year', 'Growth (%) shows speed, not size — a large economy can grow slowly.'],
    both: ['Level and annual % together', 'Both views share one chart; check each series’ basis in the table below it.'],
  }[representation];
  return (
    <>
      <ChapterHead
        title="Overview"
        purpose="See one economy’s position in a year, then its history for the chosen metric."
      />
      <div className="guide-demo">
        <div className="guide-controls">
          <ControlFace label="Focus country" value={country.name} />
          <ControlFace label="Analysis" value="Total GDP" />
          <ControlFace label="Metric" value="Total GDP — constant 2015 US$" />
          <ControlFace label="Year" value="Latest available" />
        </div>
        <UseCases
          label="Primary series representation"
          value={representation}
          onChange={setRepresentation}
          options={[
            { id: 'value', label: 'Value' },
            { id: 'growth', label: 'Growth (%)' },
            { id: 'both', label: 'Both' },
          ]}
        />
        <div className="guide-chart-frame" role="img" aria-label={`Illustrative chart area: ${axis[0]}`}>
          <span className="guide-chart-axis">{axis[0]}</span>
          <span className="guide-chart-hint">Annual observations for the selected range</span>
        </div>
        <p className="guide-read">{axis[1]} Cards above the chart give the same year’s value, rank and YoY change.</p>
        <p className="guide-read"><strong>Add series</strong> overlays a related series where the metric offers one.</p>
        <DemoNote />
      </div>
      <TryButton
        view="overview"
        preset={{ country: country.iso3, metric: 'total_constant', year: 'latest' }}
        onOpenView={onOpenView}
        onOpenPreset={onOpenPreset}
      />
    </>
  );
}

function MovementTimeline({ twoPeriod }) {
  return (
    <figure className="guide-timeline" role="img" aria-label={twoPeriod
      ? 'Timeline: 2000 to 2010 (first decade), then 2010 to 2020 (second decade)'
      : 'Timeline: 2000 to 2020, twenty years'}>
      <div className="guide-timeline-years" aria-hidden="true">
        <span>2000</span>
        {twoPeriod ? <span>2010</span> : null}
        <span>2020</span>
      </div>
      <div className="guide-timeline-track" aria-hidden="true">
        <span className="guide-timeline-dot" />
        <span className="guide-timeline-segment" />
        {twoPeriod ? <><span className="guide-timeline-dot" /><span className="guide-timeline-segment" /></> : null}
        <span className="guide-timeline-dot" />
      </div>
      <figcaption className="guide-timeline-periods" aria-hidden="true">
        {twoPeriod ? <><span>First decade</span><span>Second decade</span></> : <span>20 years</span>}
      </figcaption>
    </figure>
  );
}

function MovementChapter({ country, onOpenView, onOpenPreset }) {
  const [twoPeriod, setTwoPeriod] = useState(true);
  const [basis, setBasis] = useState('level');
  const basisNote = basis === 'level'
    ? 'Level compares the values at the endpoints.'
    : 'Period endpoint change compares % growth between endpoints — speed, not size.';
  return (
    <>
      <ChapterHead
        title="Movement"
        purpose="Track how one economy’s value, growth and rank changed over time."
      />
      <div className="guide-demo">
        <UseCases
          label="Movement example"
          value={twoPeriod ? 'two' : 'single'}
          onChange={(v) => setTwoPeriod(v === 'two')}
          options={[
            { id: 'single', label: 'Single period' },
            { id: 'two', label: 'Compare two periods' },
          ]}
        />
        <div className="guide-controls">
          <ControlFace label="Focus country" value={country.name} />
          <ControlFace label="Analysis" value="Total GDP" />
          <ControlFace label="Metric" value="Total GDP — constant 2015 US$" />
          <ControlFace label="Start year" value="2000" />
          {twoPeriod
            ? <ControlFace label="Middle year" value="2010" />
            : <ControlFace label="Middle year" value="None" />}
          <ControlFace label="End year" value="2020" />
        </div>
        <UseCases
          label="Basis"
          value={basis}
          onChange={setBasis}
          options={[
            { id: 'level', label: 'Level (value)' },
            { id: 'growth', label: 'Period endpoint change' },
          ]}
        />
        <MovementTimeline twoPeriod={twoPeriod} />
        <p className="guide-read">
          {twoPeriod
            ? 'The midpoint splits one span into two consecutive periods, so the first decade can be compared with the second. '
            : 'One span, twenty years: value, growth and rank at the endpoints, with the annual path between them. '}
          {basisNote}
        </p>
        <DemoNote />
      </div>
      <Caveats>
        <p>
          <strong>Observed</strong> ranks each period among economies calculable that period;{' '}
          <strong>Like-for-like</strong> freezes one common set and separates the focus economy’s own
          movement from changes in the observed population. Basis options vary by metric — only
          supported bases are offered. Details in{' '}
          <EditorialLink href="/methodology/" onNavigate={onOpenView ? () => onOpenView('methodology') : undefined}>Methodology</EditorialLink>.
        </p>
      </Caveats>
      <TryButton
        view="movement"
        preset={{
          country: country.iso3, metric: 'total_constant', basis,
          yearA: 2000, yearB: 2020, yearMid: twoPeriod ? 2010 : '',
        }}
        onOpenView={onOpenView}
        onOpenPreset={onOpenPreset}
      />
    </>
  );
}

const COMPARE_EXAMPLES = Object.freeze({
  economies: {
    label: 'Two economies', basisLabel: 'Total GDP level (value)',
    years: [['Start year', '2000'], ['End year', '2020']],
    result: (a, b) => `${a}: value · ${b}: value · Gap (A − B)`,
    unit: 'constant 2015 US$',
    read: 'Each level and the gap between them, in the metric’s units.',
    preset: { cmpBasis: 'level', cmpOp: 'level', cmpYearA: 2000, cmpYearB: 'none', cmpYearC: 2020 },
  },
  growth: {
    label: 'Economic growth', basisLabel: 'Period endpoint change',
    years: [['Start year', '2000'], ['End year', '2020']],
    result: (a, b) => `${a}: % change · ${b}: % change · Gap (A − B)`,
    unit: 'percentage points',
    read: 'Relative growth over the same span — scale removed, so smaller economies are not disadvantaged.',
    preset: { cmpBasis: 'growth', cmpOp: 'percent_change', cmpYearA: 2000, cmpYearB: 'none', cmpYearC: 2020 },
  },
  periods: {
    label: 'Two periods', basisLabel: 'Segmented growth',
    years: [['Start year', '2000'], ['Middle year', '2010'], ['End year', '2020']],
    result: () => '2000–2010 growth · 2010–2020 growth · Gap (A − B)',
    unit: 'percentage points, per period',
    read: 'Growth in the first decade beside growth in the second, for both entities.',
    preset: { cmpBasis: 'compare:segmented_growth', cmpOp: 'segmented_growth', cmpYearA: 2000, cmpYearB: 2010, cmpYearC: 2020 },
  },
  gap: {
    label: 'The gap', basisLabel: 'Total GDP level (value)',
    years: [['Start year', '2020']],
    result: (a, b) => `${a}: value · ${b}: value · Gap (A − B)`,
    unit: 'constant 2015 US$ at 2020',
    read: 'One year, one subtraction: how far apart the two economies are in that year.',
    preset: { cmpBasis: 'level', cmpOp: 'level', cmpYearA: 2020, cmpYearB: 'none', cmpYearC: '' },
  },
});

function CompareChapter({ country, compareB, onOpenView, onOpenPreset }) {
  const [exampleId, setExampleId] = useState('economies');
  const example = COMPARE_EXAMPLES[exampleId];
  return (
    <>
      <ChapterHead
        title="Compare"
        purpose="Put two entities side by side — levels, growth and gaps under one metric and basis."
      />
      <div className="guide-demo">
        <UseCases
          label="Compare example"
          value={exampleId}
          onChange={setExampleId}
          options={Object.entries(COMPARE_EXAMPLES).map(([id, e]) => ({ id, label: e.label }))}
        />
        <div className="guide-entities">
          <ControlFace label="Entity A" value={country.name} hint="Country" />
          <span className="guide-vs" aria-hidden="true">vs</span>
          <ControlFace label="Entity B" value={compareB.name} hint="Country" />
        </div>
        <div className="guide-controls">
          <ControlFace label="Analysis" value="Total GDP" />
          <ControlFace label="Metric" value="Total GDP — constant 2015 US$" />
          <ControlFace label="Basis" value={example.basisLabel} />
          {example.years.map(([label, value]) => <ControlFace key={label} label={label} value={value} />)}
          <ControlFace label="Comparison mode" value="Observed" />
        </div>
        <p className="guide-result-line">Result: {example.result(country.name, compareB.name)}</p>
        <p className="guide-read">{example.read} <span className="muted">({example.unit})</span></p>
        <DemoNote />
      </div>
      <Caveats>
        <p>
          Entity pickers also offer World Bank aggregates and — where the metric supports it — custom
          groups. <strong>Observed</strong> uses each entity’s stored values; <strong>Like-for-like</strong>{' '}
          freezes one common coverage rule (complete observations; aggregates cannot take part in a
          like-for-like gap). Available bases depend on the metric and entities. Details in{' '}
          <EditorialLink href="/methodology/" onNavigate={onOpenView ? () => onOpenView('methodology') : undefined}>Methodology</EditorialLink>.
        </p>
      </Caveats>
      <TryButton
        view="compare"
        preset={{
          cmpEntityA: `country:${country.iso3}`, cmpEntityB: `country:${compareB.iso3}`,
          cmpAnalysis: 'gdp_total', cmpMetric: 'total_constant', cmpMode: 'observed',
          ...example.preset,
        }}
        onOpenView={onOpenView}
        onOpenPreset={onOpenPreset}
      />
    </>
  );
}

function DataChapter({ country, onOpenView, onOpenPreset }) {
  return (
    <>
      <ChapterHead
        title="Data"
        purpose="Inspect the annual observations behind any result, year by year."
      />
      <div className="guide-demo">
        <div className="guide-controls">
          <ControlFace label="Focus country" value={country.name} />
          <ControlFace label="Metric" value="Total GDP — constant 2015 US$" />
          <ControlFace label="Period start" value="2000" />
          <ControlFace label="Period end" value="2020" />
        </div>
        <p className="guide-read"><strong>Year · Value · YoY · Rank</strong> — one row per year in the period. A dash means missing — never zero. Expand a value for its full precision.</p>
        <DemoNote />
      </div>
      <TryButton
        view="data"
        preset={{ country: country.iso3, metric: 'total_constant', startYear: 2000, endYear: 2020 }}
        onOpenView={onOpenView}
        onOpenPreset={onOpenPreset}
      />
    </>
  );
}

function RankChapter({ country, onOpenView, onOpenPreset }) {
  return (
    <>
      <ChapterHead
        title="Rank"
        purpose="Find where an economy sits in a single year."
      />
      <div className="guide-demo">
        <div className="guide-controls">
          <ControlFace label="Focus country" value={country.name} />
          <ControlFace label="Metric" value="Total GDP — constant 2015 US$" />
          <ControlFace label="Year" value="Latest available" />
          <ControlFace label="Neighbors (Verify)" value="5" />
        </div>
        <p className="guide-read"><strong>Rank · Economy · Observed value</strong> — listed in rank order for the year.</p>
        <p className="guide-read">
          The denominator counts eligible economies with a valid observation that year — check it
          before comparing ranks across years. Verify shows the neighbours around the focus economy.
        </p>
        <DemoNote />
      </div>
      <TryButton
        view="rank"
        preset={{ country: country.iso3, metric: 'total_constant', year: 'latest' }}
        onOpenView={onOpenView}
        onOpenPreset={onOpenPreset}
      />
    </>
  );
}

function YoyChapter({ country, onOpenView, onOpenPreset }) {
  return (
    <>
      <ChapterHead
        title="YoY"
        purpose="See who moved fastest in a year — momentum, not size."
      />
      <div className="guide-demo">
        <div className="guide-controls">
          <ControlFace label="Focus country" value={country.name} />
          <ControlFace label="Metric" value="Total GDP — constant 2015 US$" />
          <ControlFace label="Year" value="Latest available" />
        </div>
        <p className="guide-read"><strong>YoY rank · Previous · Current · YoY %</strong> — ranked by annual change for the year.</p>
        <p className="guide-read">
          Only economies with valid current <em>and</em> previous observations are ranked. A large
          economy can sit mid-table on growth in the same year it tops the level ranking.
        </p>
        <DemoNote />
      </div>
      <TryButton
        view="yoy"
        preset={{ country: country.iso3, metric: 'total_constant', year: 'latest' }}
        onOpenView={onOpenView}
        onOpenPreset={onOpenPreset}
      />
    </>
  );
}

const CHAPTER_COMPONENTS = Object.freeze({
  'getting-started': GettingStartedChapter,
  overview: OverviewChapter,
  movement: MovementChapter,
  compare: CompareChapter,
  data: DataChapter,
  rank: RankChapter,
  yoy: YoyChapter,
});

const FALLBACK_COUNTRY = Object.freeze({ iso3: 'IND', name: 'India' });
const FALLBACK_COMPARE_B = Object.freeze({ iso3: 'CHN', name: 'China' });

function resolveExampleCountry(country) {
  const iso3 = typeof country?.iso3 === 'string' ? country.iso3.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(iso3)) return FALLBACK_COUNTRY;
  return { iso3, name: country.name?.trim() ? country.name.trim() : iso3 };
}

export default function Guide({ chapter = 'getting-started', onChapterChange, onOpenView, onOpenPreset, country, compareB }) {
  const activeId = isGuideChapter(chapter) ? chapter : 'getting-started';
  const ActiveChapter = CHAPTER_COMPONENTS[activeId];
  // The example economy follows the application's shared focus-country
  // state (explicit pick, else IP-detected, else India). Entity B is
  // China unless that would duplicate Entity A.
  const exampleCountry = resolveExampleCountry(country);
  const resolvedB = compareB && /^[A-Z]{3}$/.test(compareB.iso3 ?? '') && compareB.iso3 !== exampleCountry.iso3
    ? { iso3: compareB.iso3, name: compareB.name?.trim() ? compareB.name.trim() : compareB.iso3 }
    : exampleCountry.iso3 === 'CHN' ? FALLBACK_COUNTRY : FALLBACK_COMPARE_B;

  const selectChapter = (id) => {
    if (id !== activeId) onChapterChange?.(id);
  };

  return (
    <div role="tabpanel" id="panel-guide" aria-labelledby="tab-guide">
      <Section
        id="guide"
        title="Guide"
        subtitle="Visual walkthroughs of each workspace — see the controls, then try the analysis. Formulas stay in Methodology."
      >
        <div className="guide-layout">
          <nav className="guide-nav" aria-label="Guide chapters">
            <ul className="guide-nav-list">
              {GUIDE_CHAPTERS.map((c) => {
                const selected = c.id === activeId;
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      className={selected ? 'guide-chapter-btn guide-chapter-btn-active' : 'guide-chapter-btn'}
                      aria-current={selected ? 'true' : undefined}
                      onClick={() => selectChapter(c.id)}
                    >
                      {c.label}
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
          <div className="guide-chapter-select">
            <SearchableSelect
              id="guide-chapter-select"
              label="Guide chapter"
              value={activeId}
              options={GUIDE_CHAPTERS.map((c) => ({ value: c.id, label: c.label }))}
              onChange={(value) => selectChapter(value)}
            />
          </div>
          <article className="guide-content" aria-labelledby="guide-chapter-heading">
            <ActiveChapter country={exampleCountry} compareB={resolvedB} onOpenView={onOpenView} onOpenPreset={onOpenPreset} />
          </article>
        </div>
      </Section>
    </div>
  );
}
