"""Run the chart acceptance matrix against the built app and a disposable fixture."""

import argparse
from contextlib import contextmanager
from math import isclose
from pathlib import Path
import re
import subprocess
import time

from playwright.sync_api import Error, expect, sync_playwright


ROOT = Path(__file__).resolve().parents[2]
WIDTHS = (320, 360, 390, 768, 1024, 1280, 1440, 1920)
WORKSPACES = {
    'movement': '&yearA=1960&yearMid=1995&yearB=2025',
    'compare': '&cmpEntityA=country:IND&cmpEntityB=country:USA&cmpYearA=1960&cmpYearC=2025',
    'overview': '',
    'data': '',
    'yoy': '&yoySub=verify',
    'rank': '&rankSub=verify',
}


@contextmanager
def fixture_url(snapshot=None):
    command = ['node', 'backend/test/helpers/chartBrowserServer.mjs']
    if snapshot is not None:
        command.append(str(snapshot))
    with subprocess.Popen(
        command, cwd=ROOT,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    ) as server:
        try:
            for line in server.stdout:
                if line.startswith('CHART_TEST_URL='):
                    yield line.strip().split('=', 1)[1]
                    return
            raise RuntimeError(f'Chart fixture exited before listening ({server.poll()})')
        finally:
            server.stdin.close()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.terminate()
                server.wait(timeout=10)


def go_to_workspace(page, base, view, theme, baseline=False):
    page.add_init_script(f"localStorage.setItem('wdi-theme', '{theme}')")
    query = '?country=IND&metric=nominal_current&startYear=1960&endYear=2025&year=2025&neighbors=30'
    page.goto(f'{base}/{view}/{query}{WORKSPACES[view]}', wait_until='domcontentloaded')
    selector = '.annual-plot-scroll, .chart-plot-scroll' if baseline else '.annual-plot-scroll'
    scroll = page.locator(selector).first
    expect(scroll).to_be_visible(timeout=45_000)
    if view == 'overview':
        history = page.locator('.overview-history')
        history.get_by_role('button', name='Both', exact=True).click()
        open_period = history.get_by_role('button', name='Period', exact=True)
        full_history = page.get_by_role('option', name='Full history', exact=True)
        if page.viewport_size['width'] <= 768:
            open_period.tap()
            full_history.tap()
        else:
            open_period.click()
            full_history.click()
        expect(history.locator('.annual-axis-right')).to_be_visible()
        expect(history.locator('.annual-timeline text').first).to_have_text('1960')
    if theme == 'dark':
        expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
    else:
        expect(page.locator('html')).not_to_have_attribute('data-theme', 'dark')
    scroll.scroll_into_view_if_needed()
    card = scroll.locator('xpath=ancestor::*[contains(@class,"chart-card")][1]')
    chart = scroll.locator('xpath=ancestor::*[contains(@class,"annual-plot-layout")][1]')
    return scroll, chart, card


def geometry(chart):
    return chart.evaluate('''chart => {
      const scroll = chart.querySelector('.annual-plot-scroll');
      const { x: left, right, top } = scroll.getBoundingClientRect();
      const axes = [...chart.querySelectorAll('.annual-axis-rail')].map(axis => {
        const box = axis.getBoundingClientRect();
        const unit = axis.querySelector('.annual-axis-unit').getBoundingClientRect();
        const ticks = [...axis.querySelectorAll('text')].map(tick => {
          const { x, right } = tick.getBoundingClientRect();
          return { x, right, y: Number(tick.getAttribute('y')), value: tick.lastChild.textContent };
        });
        return { x: box.x, right: box.right, unitX: unit.x, unitY: unit.y - top, unitRight: unit.right, ticks };
      });
      const guides = [...chart.querySelectorAll('.annual-reference')].map(guide => {
        const tick = [...chart.querySelectorAll('.annual-reference-year')].find(t => t.textContent === guide.dataset.year);
        return [guide.dataset.year, guide.getBoundingClientRect().x, tick?.getAttribute('x'), guide.getAttribute('x1')];
      });
      const labels = [...chart.querySelectorAll('.annual-timeline text')].map(tick => {
        const box = tick.getBoundingClientRect();
        return { x: box.x, right: box.right, center: (box.left + box.right) / 2, label: tick.textContent,
          visible: tick.getAttribute('visibility') !== 'hidden' };
      });
      const bounds = [...chart.querySelectorAll('.annual-axis-bounds li')].map(li => li.textContent);
      return { axes, guides, labels, bounds, left, right, width: scroll.clientWidth, offset: scroll.scrollLeft,
        extent: scroll.scrollWidth - scroll.clientWidth };
    }''')


def assert_fixed_rails(chart, before, after):
    assert len(before['axes']) == len(after['axes'])
    for old, axis in zip(before['axes'], after['axes']):
        for coordinate in ('x', 'right', 'unitX', 'unitY', 'unitRight'):
            assert isclose(old[coordinate], axis[coordinate], abs_tol=0.6), (old, axis, coordinate)
        assert axis['x'] <= axis['unitX'] <= axis['unitRight'] <= axis['right'] + 0.6, axis
        assert axis['ticks'], axis
        for tick in axis['ticks']:
            assert axis['x'] - 0.6 <= tick['x'] < tick['right'] <= axis['right'] + 0.6, (axis, tick)
    assert after['axes'][0]['right'] <= after['left'] + 0.6
    if len(after['axes']) == 2:
        assert after['axes'][1]['x'] >= after['right'] - 0.6
    assert chart.locator('.annual-region-svg').count() == 1


def settle_frames(page):
    page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')


def jump(page, scroll, offset):
    scroll.evaluate('(node, offset) => { node.scrollLeft = offset; }', offset)
    settle_frames(page)


def swipe(page, scroll):
    scroll.evaluate("el => el.scrollIntoView({block:'center',inline:'nearest'})")
    box = scroll.bounding_box()
    assert box and box['width'] >= 105, box
    client = page.context.new_cdp_session(page)
    try:
        x, y = box['x'] + box['width'] * .8, box['y'] + 115
        assert scroll.evaluate('(el, point) => el.contains(document.elementFromPoint(point.x, point.y))', {'x':x,'y':y}), 'touch starts on the plot'
        client.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': x, 'y': y}]})
        for step in range(1, 11):
            point = {'x': x - step * box['width'] * .06, 'y': y}
            client.send('Input.dispatchTouchEvent', {'type': 'touchMove', 'touchPoints': [point]})
            time.sleep(.02)
        client.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
    finally:
        client.detach()
    page.wait_for_function('''() => document.querySelector('.annual-plot-scroll').scrollLeft > 10''')
    page.wait_for_function('''() => new Promise(resolve => {
      const scroll = document.querySelector('.annual-plot-scroll');
      const previous = scroll.scrollLeft;
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(scroll.scrollLeft === previous)));
    })''')


def inspect_label(page, scroll, chart, label, touch):
    x = (label['center'] - scroll.bounding_box()['x'])
    if touch:
        scroll.tap(position={'x': x, 'y': 110})
    else:
        scroll.click(position={'x': x, 'y': 110})
    tooltip = chart.locator('.annual-tooltip')
    expect(tooltip.locator('strong')).to_have_text(label['label'])
    cursor = chart.locator('.annual-cursor[data-slot]')
    expect(cursor).to_have_attribute('data-slot', label['label'])
    assert abs(cursor.bounding_box()['x'] - label['center']) <= 1
    metrics = tooltip.evaluate('''tooltip => {
      const tip = tooltip.getBoundingClientRect();
      const plot = tooltip.closest('.annual-plot-layout').querySelector('.annual-plot-scroll').getBoundingClientRect();
      const dl = tooltip.querySelector('dl');
      const values = [...dl.querySelectorAll('dd')].map(dd => dd.getBoundingClientRect());
      return { width: tip.width, overflowing: dl.scrollWidth > dl.clientWidth + 1,
        bounds: values.every(box => box.left >= tip.left && box.right <= tip.right),
        clipped: tip.top < plot.bottom && (tip.left < plot.left || tip.right > plot.right) };
    }''')
    assert metrics['width'] >= 145 and not metrics['overflowing'] and metrics['bounds'] and not metrics['clipped'], metrics


def assert_page_width(page):
    assert page.evaluate('''() => document.documentElement.scrollWidth <= innerWidth &&
      document.body.scrollWidth <= innerWidth && scrollX === 0''')


def assert_evidence(card, page, view):
    if view == 'overview':
        evidence = card.locator('.annual-evidence details').first
        evidence.locator(':scope > summary').click()
        table = evidence.locator('.table-scroll')
        assert table.evaluate('el => el.clientWidth <= el.closest(".chart-card").clientWidth')
        table.locator('.history-value summary').first.click()
        expect(table.get_by_text('Exact value:', exact=False).first).to_be_visible()
        assert_page_width(page)


def screenshot(target, path):
    target.evaluate("element => element.scrollIntoView({block: 'center', inline: 'nearest'})")
    target.screenshot(path=path)


def capture_baseline(page, base, view, width, theme, screenshots):
    scroll, chart, card = go_to_workspace(page, base, view, theme, baseline=True)
    target = chart if view == 'overview' else card
    screenshot(target, screenshots / f'before-{view}-{width}-{theme}-start.png')
    jump(page, scroll, 620)
    if view == 'overview':
        action = scroll.tap if width <= 768 else scroll.click
        action(position={'x': 35, 'y': 110})
    screenshot(target, screenshots / f'before-{view}-{width}-{theme}-scrolled.png')


def check_fixture_extremes(page, scroll, chart, mode):
    # The fixture has a positive spike, a following contraction, and an absent level.
    timeline_width = chart.locator('.annual-timeline').bounding_box()['width']
    step = timeline_width / 66
    def read(year):
        snapshot = geometry(chart)
        jump(page, scroll, step * (year - 1960) - snapshot['width'] / 2)
        x = (year - 1960 + .5) * step - geometry(chart)['offset']
        scroll.click(position={'x': x, 'y': 110})
        tooltip = chart.locator('.annual-tooltip')
        expect(tooltip.locator('strong')).to_have_text(str(year))
        values = tooltip.locator('dd').all_text_contents()
        mark = 'circle' if mode == 'Line chart' else 'rect'
        marks = chart.locator(f'[data-series-id] {mark}[data-index="{year - 1960}"]')
        if year == 2000:
            assert marks.count() == 0
        else:
            assert marks.count() == 2
            if mode == 'Bar chart':
                rate = marks.nth(1)
                zero = float(chart.locator('.annual-zero-line').get_attribute('y1'))
                y = float(rate.get_attribute('y'))
                height = float(rate.get_attribute('height'))
                if year == 2006:
                    assert height > 0 and isclose(y + height, zero, abs_tol=0.1)
                elif year == 2007:
                    assert height > 0 and isclose(y, zero, abs_tol=0.1)
                else:
                    assert height == 0
            else:
                assert all(abs(float(mark.get_attribute('cx')) - (year - 1960 + .5) * step) < 0.5
                           for mark in marks.all())
        scroll.press('Escape')
        return values

    assert read(2000) == ['Missing', 'Missing']
    assert any(re.search(r'90(?:\.0+)?K', text) for text in read(2006))
    assert any(re.search(r'[-−]99\.', text) for text in read(2007))
    assert '0.00%' in read(2008)


def check_workspace(page, base, view, width, theme, screenshots):
    scroll, chart, card = go_to_workspace(page, base, view, theme)
    annual = view not in ('rank', 'yoy')
    touch = width <= 768
    page.wait_for_load_state('networkidle')
    requests = []
    page.on('request', lambda request: requests.append(request.url) if '/api/' in request.url else None)
    db_url = base + '/__chart_test/database'
    database_before = page.request.get(db_url, max_retries=2).json()
    fixed = card.get_by_role('button', name='Fixed', exact=True)
    target = card if view in ('rank', 'yoy') else chart
    take_screenshots = screenshots and width in (320, 768, 1440)
    if take_screenshots:
        screenshot(target, screenshots / f'after-{view}-{width}-{theme}-start.png')
        if view == 'overview':
            # Match the pre-change screenshot's Auto mode, scroll offset and tap.
            jump(page, scroll, 620)
            action = scroll.tap if touch else scroll.click
            action(position={'x': 35, 'y': 110})
            expect(chart.locator('.annual-tooltip')).to_be_visible()
            screenshot(target, screenshots / f'after-{view}-{width}-{theme}-auto-scrolled.png')
            scroll.press('Escape')
    if annual:
        expect(fixed).to_be_visible()
        fixed.click()
    jump(page, scroll, 0)
    initial = geometry(chart)
    assert_page_width(page)
    assert card.locator('.annual-toolbar, .annual-legend, .chart-legend-html').evaluate_all(
        'items => items.every(item => item.scrollWidth <= item.clientWidth + 1)')
    assert len(initial['axes']) == (2 if view == 'overview' else 1), initial
    assert initial['width'] >= (135 if view == 'overview' else 165), initial
    assert initial['extent'] > 25, initial

    if width == 390:
        swipe(page, scroll)
    jump(page, scroll, min(620, initial['extent']))
    scrolled = geometry(chart)
    shift = scrolled['offset'] - initial['offset']
    assert shift > 25
    assert_fixed_rails(chart, initial, scrolled)
    assert initial['axes'] == scrolled['axes'] and initial['bounds'] == scrolled['bounds']
    assert isclose(scrolled['labels'][0]['center'] - initial['labels'][0]['center'], -shift, abs_tol=1)
    if view == 'compare':
        assert len(scrolled['guides']) >= 2, scrolled
    for (year, old_x, _, _), (actual, x, tick_x, guide_x) in zip(initial['guides'], scrolled['guides']):
        assert year == actual and tick_x == guide_x and isclose(x - old_x, -shift, abs_tol=1)
    visible_ticks = [label for label in scrolled['labels'] if label['visible']]
    assert visible_ticks and all(scrolled['left'] - 1 <= tick['x'] <= tick['right'] <= scrolled['right'] + 1
                                 for tick in visible_ticks), visible_ticks
    visible = visible_ticks[len(visible_ticks) // 2]
    inspect_label(page, scroll, chart, visible, touch)
    assert_page_width(page)
    if take_screenshots:
        screenshot(target, screenshots / f'after-{view}-{width}-{theme}-scrolled.png')
    cursor = chart.locator('.annual-cursor[data-slot]')
    guide_x = cursor.bounding_box()['x']
    nudge = 8 if scrolled['offset'] + 8 <= scrolled['extent'] else -8
    jump(page, scroll, scrolled['offset'] + nudge)
    expect(chart.locator('.annual-tooltip strong')).to_have_text(visible['label'])
    assert isclose(cursor.bounding_box()['x'], guide_x - nudge, abs_tol=1)
    scroll.press('Escape')
    expect(chart.locator('.annual-tooltip')).to_have_count(0)

    if annual:
        card.get_by_role('button', name='Auto', exact=True).click()
        for mode in ('Line chart', 'Bar chart'):
            card.get_by_role('button', name=mode, exact=True).click()
            jump(page, scroll, 0)
            early = geometry(chart)
            jump(page, scroll, early['extent'])
            late = geometry(chart)
            assert_fixed_rails(chart, early, late)
            assert early['bounds'] != late['bounds'], (view, width, mode, early['bounds'])
            mark = 'path' if mode == 'Line chart' else 'rect'
            opposite = 'rect' if mode == 'Line chart' else 'path'
            assert chart.locator(f'[data-series-id] {mark}').count() > 0
            assert chart.locator(f'[data-series-id] {opposite}').count() == 0
            if view == 'overview' and width in (320, 1440) and theme == 'light':
                check_fixture_extremes(page, scroll, chart, mode)

    scroll.press('End')
    expect(chart.locator('.annual-tooltip')).to_be_visible()
    expect(chart.locator('.annual-tooltip strong')).to_have_text(initial['labels'][-1]['label'])
    scroll.press('Escape')
    # Reflow the same mounted chart instead of reloading the workspace.
    previous_width = geometry(chart)['width']
    page.set_viewport_size({'width': 768 if width == 320 else 320, 'height': 900})
    page.wait_for_function('''previous => document.querySelector('.annual-plot-scroll').clientWidth !== previous''', arg=previous_width)
    settle_frames(page)
    assert_page_width(page)
    assert_evidence(card, page, view)
    assert not requests, requests
    assert page.request.get(db_url, max_retries=2).json() == database_before, 'scroll, resize or inspection touched the database'


def run(browser, base, args):
    widths = args.width or WIDTHS
    views = args.workspace or WORKSPACES
    failed = []
    for theme in args.theme or ('light', 'dark'):
        for width in widths:
            for view in views:
                if args.baseline_url and (view not in ('overview', 'rank') or width not in (320, 768, 1440)):
                    continue
                page = browser.new_page(viewport={'width': width, 'height': 900}, color_scheme=theme,
                                        is_mobile=width <= 768, has_touch=width <= 768, reduced_motion='reduce')
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                # A fixture run must never depend on any network service beyond loopback.
                page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(base + '/') else route.abort())
                try:
                    case = f'{theme} {width:4d} {view}'
                    if args.baseline_url:
                        capture_baseline(page, base, view, width, theme, args.screenshots)
                    else:
                        check_workspace(page, base, view, width, theme, args.screenshots)
                    assert not errors, errors
                    print(f'PASS {case}', flush=True)
                except (AssertionError, Error) as error:
                    failed.append(case)
                    print(f'FAIL {case}\n{error}', flush=True)
                finally:
                    page.close()
    if failed:
        raise SystemExit(f'{len(failed)} chart browser cases failed: {", ".join(failed)}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--screenshots', type=Path)
    parser.add_argument('--width', type=int, action='append', choices=WIDTHS)
    parser.add_argument('--workspace', action='append', choices=WORKSPACES)
    parser.add_argument('--theme', action='append', choices=('light', 'dark'))
    parser.add_argument('--baseline-url', help='Capture only, against an earlier build of the same local fixture')
    args = parser.parse_args()
    if args.baseline_url and (not args.screenshots or not re.fullmatch(r'http://127\.0\.0\.1:\d+', args.baseline_url)):
        parser.error('--baseline-url requires a loopback fixture URL and --screenshots')
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        print(f'Chromium {browser.version}', flush=True)
        if args.baseline_url:
            run(browser, args.baseline_url, args)
        else:
            with fixture_url() as base:
                run(browser, base, args)
        print('Chart browser matrix passed.', flush=True)


if __name__ == '__main__':
    main()
