/**
 * Guide workspace tests (Update 016, visual-walkthrough revision).
 *
 * Covers navigation from the header, the Analytical views drawer and the
 * homepage link; chapter switching (only the selected chapter renders);
 * interactive example switching for Movement, Compare and Overview;
 * accurate control labels; Try-this-analysis presets; URL persistence
 * across reload and Back/Forward; keyboard access; and the absence of
 * API requests caused by Guide rendering or chapter/example switching.
 */
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushReact, stubFetch } from '../test-utils.js';
import App from '../App.jsx';
import Guide, { GUIDE_CHAPTERS, isGuideChapter } from './Guide.jsx';
import { pagePath, viewAtPath } from '../config/publicPages.js';

function renderGuide(props = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const merged = {
    chapter: 'getting-started', onChapterChange: vi.fn(), onOpenView: vi.fn(), onOpenPreset: vi.fn(),
    country: { iso3: 'IND', name: 'India' }, compareB: { iso3: 'CHN', name: 'China' }, ...props,
  };
  act(() => { root.render(<Guide {...merged} />); });
  return { container, root, props: merged, cleanup: () => act(() => root.unmount()) || container.remove() };
}

function Harness(props) {
  const [chapter, setChapter] = useState('getting-started');
  return <Guide chapter={chapter} onChapterChange={setChapter} {...props} />;
}

function chapterButton(container, label) {
  return [...container.querySelectorAll('.guide-chapter-btn')].find((b) => b.textContent === label);
}

function segmentedButton(container, label) {
  return [...container.querySelectorAll('.segmented-tab')].find((b) => b.textContent === label);
}

function click(el) {
  act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}

describe('Guide visual walkthrough (unit)', () => {
  let stub = null;
  afterEach(() => { stub?.restore(); stub = null; document.body.innerHTML = ''; });

  it('exposes the ten chapters and guide routing metadata', () => {
    expect(GUIDE_CHAPTERS.map((c) => c.id)).toEqual([
      'getting-started', 'overview', 'movement', 'compare', 'data', 'rank', 'yoy',
    ]);
    expect(isGuideChapter('movement')).toBe(true);
    expect(isGuideChapter('coverage')).toBe(false);
    expect(isGuideChapter('audit')).toBe(false);
    expect(isGuideChapter('status')).toBe(false);
    expect(isGuideChapter('nope')).toBe(false);
    expect(pagePath('guide')).toBe('/guide/');
    expect(viewAtPath('/guide/')).toBe('guide');
  });

  it('renders only the selected chapter with no prev/next navigation', () => {
    const { container, cleanup } = renderGuide({ chapter: 'overview' });
    expect(container.querySelector('#guide-chapter-heading').textContent).toBe('Overview');
    expect(container.textContent).not.toContain('First decade');
    expect(container.textContent).not.toContain('Valid year pairs');
    expect(container.querySelector('.guide-prevnext')).toBeNull();
    expect(container.querySelector('.guide-example')).toBeNull();
    cleanup();
  });

  it('every chapter is reachable and shows its own heading', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => { root.render(<Harness onOpenView={vi.fn()} onOpenPreset={vi.fn()} />); });
    for (const chapter of GUIDE_CHAPTERS) {
      const button = chapterButton(container, chapter.label);
      expect(button, chapter.label).toBeTruthy();
      click(button);
      expect(container.querySelector('#guide-chapter-heading').textContent).toBe(chapter.label);
      expect(button.getAttribute('aria-current')).toBe('true');
      expect(button.className).toContain('guide-chapter-btn-active');
    }
    act(() => root.unmount());
    container.remove();
  });

  it('getting started chooser opens the matching workspace', () => {
    const { container, props, cleanup } = renderGuide({});
    const row = [...container.querySelectorAll('.guide-chooser-row')]
      .find((el) => el.textContent.includes('Compare historical periods'));
    expect(row).toBeTruthy();
    click(row);
    expect(props.onOpenView).toHaveBeenCalledWith('movement');
    cleanup();
  });

  it('Movement demos switch between single-period and two-period configurations', () => {
    const { container, cleanup } = renderGuide({ chapter: 'movement' });
    // Default: two-period example with the actual control labels.
    expect(container.textContent).toContain('Focus country');
    expect(container.textContent).toContain('India');
    expect(container.textContent).toContain('Total GDP — constant 2015 US$');
    expect(container.textContent).toContain('Start year');
    expect(container.textContent).toContain('Middle year');
    expect(container.textContent).toContain('2010');
    expect(container.textContent).toContain('First decade');
    expect(container.textContent).toContain('Second decade');
    expect(container.textContent).toContain('two consecutive periods');
    expect(container.querySelector('.guide-timeline').textContent).not.toMatch(/\d+\.\d+/);

    const single = segmentedButton(container, 'Single period');
    expect(single).toBeTruthy();
    click(single);
    expect(container.textContent).toContain('20 years');
    expect(container.textContent).not.toContain('First decade');
    expect(container.textContent).toContain('None');

    click(segmentedButton(container, 'Compare two periods'));
    expect(container.textContent).toContain('First decade');
    cleanup();
  });

  it('Movement basis chips switch the interpretation and the Try preset', () => {
    const { container, props, cleanup } = renderGuide({ chapter: 'movement' });
    click(segmentedButton(container, 'Period endpoint change'));
    expect(container.textContent).toContain('% growth between endpoints');
    const tryButton = [...container.querySelectorAll('a')].find((b) => b.textContent.includes('Try this analysis'));
    click(tryButton);
    expect(props.onOpenPreset).toHaveBeenCalledWith('movement', expect.objectContaining({
      country: 'IND', metric: 'total_constant', basis: 'growth', yearA: 2000, yearMid: 2010, yearB: 2020,
    }));
    cleanup();
  });

  it('example economy follows the shared focus country, with India fallback', () => {
    const detected = renderGuide({ chapter: 'movement', country: { iso3: 'USA', name: 'United States' } });
    expect(detected.container.textContent).toContain('United States');
    expect(detected.container.querySelector('.guide-control-face .combo-chevron')).toBeNull();
    const link = [...detected.container.querySelectorAll('a')].find((a) => a.textContent.includes('Try this analysis'));
    expect(link.className).toContain('editorial-link');
    expect(detected.container.querySelector('.btn-primary')).toBeNull();
    click(link);
    expect(detected.props.onOpenPreset).toHaveBeenCalledWith('movement', expect.objectContaining({ country: 'USA' }));
    detected.cleanup();

    const fallback = renderGuide({ chapter: 'movement', country: undefined });
    expect(fallback.container.textContent).toContain('India');
    fallback.cleanup();
  });

  it('Compare never duplicates the example economy across both entities', () => {
    const { container, props, cleanup } = renderGuide({
      chapter: 'compare',
      country: { iso3: 'CHN', name: 'China' },
      compareB: { iso3: 'CHN', name: 'China' },
    });
    expect(container.textContent).toContain('Entity A');
    const tryButton = [...container.querySelectorAll('a')].find((b) => b.textContent.includes('Try this analysis'));
    click(tryButton);
    const [, preset] = props.onOpenPreset.mock.calls.at(-1);
    expect(preset.cmpEntityA).toBe('country:CHN');
    expect(preset.cmpEntityB).toBe('country:IND');
    cleanup();
  });

  it('Compare demos switch entities-independent examples with accurate bases', () => {
    const { container, props, cleanup } = renderGuide({ chapter: 'compare' });
    expect(container.textContent).toContain('Entity A');
    expect(container.textContent).toContain('Entity B');
    expect(container.textContent).toContain('India');
    expect(container.textContent).toContain('China');
    expect(container.textContent).toContain('Gap (A − B)');

    click(segmentedButton(container, 'Two periods'));
    expect(container.textContent).toContain('Segmented growth');
    expect(container.textContent).toContain('Middle year');
    const tryButton = [...container.querySelectorAll('a')].find((b) => b.textContent.includes('Try this analysis'));
    click(tryButton);
    expect(props.onOpenPreset).toHaveBeenCalledWith('compare', expect.objectContaining({
      cmpEntityA: 'country:IND', cmpEntityB: 'country:CHN', cmpAnalysis: 'gdp_total',
      cmpMetric: 'total_constant', cmpBasis: 'compare:segmented_growth', cmpOp: 'segmented_growth',
      cmpYearA: 2000, cmpYearB: 2010, cmpYearC: 2020,
    }));

    click(segmentedButton(container, 'The gap'));
    expect(container.textContent).toContain('Total GDP level (value)');
    cleanup();
  });

  it('Overview representation switch changes the illustrated perspective', () => {
    const { container, cleanup } = renderGuide({ chapter: 'overview' });
    expect(container.textContent).toContain('Add series');
    expect(container.querySelector('.guide-chart-axis').textContent).toContain('Annual level');
    click(segmentedButton(container, 'Growth (%)'));
    expect(container.querySelector('.guide-chart-axis').textContent).toContain('Annual % change');
    click(segmentedButton(container, 'Value'));
    expect(container.querySelector('.guide-chart-axis').textContent).toContain('Annual level');
    cleanup();
  });

  it('Data, Rank and YoY describe their structure without placeholder tables or invented values', () => {
    for (const [chapter, header] of [['data', 'Year · Value · YoY · Rank'], ['rank', 'Rank · Economy · Observed value'], ['yoy', 'YoY rank · Previous · Current · YoY %']]) {
      const { container, cleanup } = renderGuide({ chapter });
      expect(container.textContent, chapter).toContain(header);
      expect(container.textContent, chapter).toContain('Illustration of the workspace controls');
      expect(container.querySelector('table'), chapter).toBeNull();
      expect(container.textContent, chapter).not.toMatch(/\d+\.\d+/);
      cleanup();
    }
  });

  it('obsolete chapter ids fall back gracefully to Getting started', () => {
    for (const obsolete of ['coverage', 'audit', 'status']) {
      const { container, cleanup } = renderGuide({ chapter: obsolete });
      expect(container.querySelector('#guide-chapter-heading').textContent).toBe('Getting started');
      cleanup();
    }
  });

  it('documents no invented functionality in any chapter', () => {
    for (const chapter of GUIDE_CHAPTERS) {
      const { container, cleanup } = renderGuide({ chapter: chapter.id });
      expect(container.textContent, chapter.id).not.toMatch(/forecast|projection|download|sign up|log in/i);
      cleanup();
    }
  });

  it('mobile chapter selector is the shared custom dropdown (no native select)', async () => {
    const { container, props, cleanup } = renderGuide({ chapter: 'rank' });
    expect(container.querySelector('select')).toBeNull();
    const trigger = container.querySelector('#guide-chapter-select');
    expect(trigger).toBeTruthy();
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger.textContent).toContain('Rank');
    click(trigger);
    await flushReact(act);
    const options = [...document.querySelectorAll('.combo-option')];
    expect(options).toHaveLength(GUIDE_CHAPTERS.length);
    for (const chapter of GUIDE_CHAPTERS) {
      expect(options.some((o) => o.textContent.includes(chapter.label)), chapter.label).toBe(true);
    }
    const dataOption = options.find((o) => o.textContent.includes('Data'));
    act(() => { dataOption.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    await flushReact(act);
    expect(props.onChapterChange).toHaveBeenCalledWith('data');
    cleanup();
  });

  it('interactive examples are keyboard reachable', () => {
    const { container, cleanup } = renderGuide({ chapter: 'movement' });
    const single = segmentedButton(container, 'Single period');
    single.focus();
    expect(document.activeElement).toBe(single);
    expect(single.getAttribute('aria-pressed')).toBe('false');
    click(single);
    expect(single.getAttribute('aria-pressed')).toBe('true');
    const button = chapterButton(container, 'Compare');
    button.focus();
    expect(document.activeElement).toBe(button);
    cleanup();
  });

  it('renders static content without any API request', async () => {
    stub = stubFetch([]);
    const { container, cleanup } = renderGuide({ chapter: 'compare' });
    await flushReact(act);
    click(segmentedButton(container, 'Economic growth'));
    click(chapterButton(container, 'YoY'));
    await flushReact(act);
    expect(stub.calls).toEqual([]);
    cleanup();
  });
});

const YEARS = { years: [2000, 2010, 2020, 2024], minYear: 2000, maxYear: 2024, defaults: { startYear: 2000, endYear: 2024 }, perMetric: {} };
const COUNTRIES = {
  countries: [
    { iso3: 'IND', name: 'India' },
    { iso3: 'CHN', name: 'China' },
    { iso3: 'USA', name: 'United States' },
  ],
};
const INDICATORS = {
  subjects: [{ key: 'gdp_per_capita', label: 'GDP per capita' }, { key: 'prices', label: 'Prices' }],
  production: [
    { key: 'nominal_current', subject: 'gdp_per_capita', label: 'Nominal GDP per capita', shortLabel: 'Nominal', unit: 'current US$', indicatorCode: 'NY.GDP.PCAP.CD', rankingDirection: 'DESC', observationType: 'LEVEL', validChangeTypes: ['ABSOLUTE', 'PERCENT', 'YOY', 'CAGR'], periodAggregation: [] },
    { key: 'total_constant', subject: 'gdp_total', label: 'Total GDP — constant 2015 US$', shortLabel: 'Constant 2015 US$', unit: 'constant 2015 US$', indicatorCode: 'NY.GDP.MKTP.KD', rankingDirection: 'DESC', observationType: 'LEVEL', validChangeTypes: ['ABSOLUTE', 'PERCENT', 'YOY', 'CAGR'], periodAggregation: [] },
  ],
  methodology: {},
};

function baseStubs() {
  return stubFetch([
    ['/api/geo/country', { iso3: null, source: 'fallback' }],
    ['/api/years', YEARS],
    ['/api/countries', COUNTRIES],
    ['/api/indicators', INDICATORS],
    ['/api/entities', { entities: [] }],
    ['/api/compare', { available: false, reason: 'stub_no_data' }],
  ]);
}

function renderApp(url) {
  window.history.replaceState(null, '', url);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => { root.render(<App />); });
  return { container, cleanup: () => act(() => root.unmount()) || container.remove() };
}

function traverseHistory(action) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('History traversal did not emit popstate')), 5000);
    window.addEventListener('popstate', () => { clearTimeout(timeout); resolve(); }, { once: true });
    action();
  });
}

async function goBack() { await act(async () => { await traverseHistory(() => window.history.back()); }); await flushReact(act); }
async function goForward() { await act(async () => { await traverseHistory(() => window.history.forward()); }); await flushReact(act); }

describe('Guide navigation in the application shell', () => {
  let stub = null;
  beforeEach(() => { window.history.replaceState(null, '', '/'); });
  afterEach(() => {
    stub?.restore(); stub = null;
    document.body.innerHTML = '';
    window.history.replaceState(null, '', '/');
  });

  it('header tab opens the Guide with active indication and guideChapter URL state', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/');
    await flushReact(act);
    const tab = [...container.querySelectorAll('.tab')].find((el) => el.textContent === 'Guide');
    expect(tab).toBeTruthy();
    click(tab);
    await flushReact(act);
    expect(container.querySelector('#panel-guide')).toBeTruthy();
    expect(tab.className).toContain('tab-active');
    expect(tab.getAttribute('aria-selected')).toBe('true');
    const params = new URLSearchParams(window.location.search);
    expect(params.get('view')).toBe('guide');
    expect(params.get('guideChapter')).toBe('getting-started');
    expect(window.location.pathname).toBe('/guide/');
    cleanup();
  });

  it('Analytical views drawer opens the Guide', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/');
    await flushReact(act);
    click(container.querySelector('#navdrawer-trigger'));
    const item = [...document.querySelectorAll('.navdrawer-item')].find((el) => el.textContent.includes('Guide'));
    expect(item).toBeTruthy();
    click(item);
    await flushReact(act);
    expect(container.querySelector('#panel-guide')).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('view')).toBe('guide');
    cleanup();
  });

  it('homepage "Read the guide" link opens the Guide', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/');
    await flushReact(act);
    const link = [...container.querySelectorAll('a')].find((a) => a.textContent.includes('Read the guide'));
    expect(link).toBeTruthy();
    expect(link.getAttribute('href')).toBe('/guide/');
    click(link);
    await flushReact(act);
    expect(container.querySelector('#panel-guide')).toBeTruthy();
    cleanup();
  });

  it('chapter switching persists in the URL, survives reload, and Back/Forward restores chapters', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/?view=guide');
    await flushReact(act);
    click(chapterButton(container, 'Movement'));
    await flushReact(act);
    expect(container.querySelector('#guide-chapter-heading').textContent).toBe('Movement');
    expect(new URLSearchParams(window.location.search).get('guideChapter')).toBe('movement');

    await goBack();
    expect(container.querySelector('#guide-chapter-heading').textContent).toBe('Getting started');

    await goForward();
    expect(container.querySelector('#guide-chapter-heading').textContent).toBe('Movement');
    cleanup();
    document.body.innerHTML = '';

    const second = renderApp(window.location.pathname + window.location.search);
    await flushReact(act);
    expect(second.container.querySelector('#guide-chapter-heading').textContent).toBe('Movement');
    second.cleanup();
  });

  it('deep link selects the requested chapter on load', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/guide/?view=guide&guideChapter=compare');
    await flushReact(act);
    expect(container.querySelector('#guide-chapter-heading').textContent).toBe('Compare');
    cleanup();
  });

  it('chapter and example switching cause no additional API requests', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/?view=guide&guideChapter=movement');
    await flushReact(act);
    const before = stub.calls.length;
    click(segmentedButton(container, 'Single period'));
    await flushReact(act);
    click(chapterButton(container, 'YoY'));
    await flushReact(act);
    expect(stub.calls.length).toBe(before);
    cleanup();
  });

  it('"Try this analysis" opens Movement with the illustrated selections', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/?view=guide&guideChapter=movement');
    await flushReact(act);
    const tryButton = [...container.querySelectorAll('a')].find((b) => b.textContent.includes('Try this analysis'));
    expect(tryButton).toBeTruthy();
    click(tryButton);
    await flushReact(act);
    const params = new URLSearchParams(window.location.search);
    expect(params.get('view')).toBe('movement');
    expect(params.get('country')).toBe('IND');
    expect(params.get('metric')).toBe('total_constant');
    expect(params.get('yearA')).toBe('2000');
    expect(params.get('yearMid')).toBe('2010');
    expect(params.get('yearB')).toBe('2020');
    cleanup();
  });

  it('"Try this analysis" opens Compare with the illustrated entities and period', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/?view=guide&guideChapter=compare');
    await flushReact(act);
    click(segmentedButton(container, 'Two periods'));
    await flushReact(act);
    const tryButton = [...container.querySelectorAll('a')].find((b) => b.textContent.includes('Try this analysis'));
    click(tryButton);
    await flushReact(act);
    const params = new URLSearchParams(window.location.search);
    expect(params.get('view')).toBe('compare');
    expect(params.get('cmpEntityA')).toBe('country:IND');
    expect(params.get('cmpEntityB')).toBe('country:CHN');
    expect(params.get('cmpMetric')).toBe('total_constant');
    expect(params.get('cmpYearA')).toBe('2000');
    expect(params.get('cmpYearB')).toBe('2010');
    expect(params.get('cmpYearC')).toBe('2020');
    cleanup();
  });

  it('Guide examples follow the IP-detected focus country with no extra detection requests', async () => {
    stub = stubFetch([
      ['/api/geo/country', { iso3: 'USA', source: 'geoip' }],
      ['/api/years', YEARS],
      ['/api/countries', COUNTRIES],
      ['/api/indicators', INDICATORS],
      ['/api/entities', { entities: [] }],
      ['/api/compare', { available: false, reason: 'stub_no_data' }],
    ]);
    const { container, cleanup } = renderApp('/?view=guide&guideChapter=movement');
    await flushReact(act);
    expect(container.textContent).toContain('United States');
    const detectionCalls = () => stub.calls.filter((h) => h.includes('/api/geo') || h.includes('/api/location')).length;
    const before = detectionCalls();
    const totalBefore = stub.calls.length;
    const tryLink = [...container.querySelectorAll('a')].find((a) => a.textContent.includes('Try this analysis'));
    expect(tryLink.className).toContain('editorial-link');
    click(tryLink);
    await flushReact(act);
    const params = new URLSearchParams(window.location.search);
    expect(params.get('view')).toBe('movement');
    expect(params.get('country')).toBe('USA');
    expect(detectionCalls()).toBe(before);
    expect(stub.calls.length).toBeGreaterThanOrEqual(totalBefore);
    cleanup();
  });

  it('Guide falls back to India when detection is unavailable', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/?view=guide&guideChapter=movement');
    await flushReact(act);
    expect(container.querySelector('.guide-control-face')?.textContent).toContain('India');
    cleanup();
  });

  it('Methodology and analytical navigation remain intact after visiting the Guide', async () => {
    stub = baseStubs();
    const { container, cleanup } = renderApp('/?view=guide&guideChapter=compare');
    await flushReact(act);
    const methodologyTab = [...container.querySelectorAll('.tab')].find((el) => el.textContent === 'Methodology');
    click(methodologyTab);
    await flushReact(act);
    expect(new URLSearchParams(window.location.search).get('view')).toBe('methodology');
    expect(container.querySelector('#guide-chapter-heading')).toBeNull();

    click(container.querySelector('#navdrawer-trigger'));
    const labels = [...document.querySelectorAll('.navdrawer-item')].map((el) => el.textContent);
    for (const label of ['Overview', 'Movement', 'Compare', 'Coverage', 'Audit', 'Status']) {
      expect(labels.some((text) => text.includes(label)), label).toBe(true);
    }
    const overview = [...document.querySelectorAll('.navdrawer-item')].find((el) => el.textContent.includes('Overview'));
    click(overview);
    await flushReact(act);
    expect(new URLSearchParams(window.location.search).get('view')).toBe('overview');
    cleanup();
  });
});
