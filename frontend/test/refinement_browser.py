"""Capture and check the reported refinement scenarios against a loopback fixture."""
import argparse
from contextlib import nullcontext
import os
from pathlib import Path
import re
from urllib.parse import urlencode
from playwright.sync_api import sync_playwright, expect
from chart_browser import fixture_url


def movement(metric, basis):
    return '/movement/?' + urlencode(dict(country='IND', metric=metric, basis=basis,
                                          yearA=2004, yearMid=2014, yearB=2024))


def compare(metric, basis):
    return '/compare/?' + urlencode(dict(country='IND', cmpEntityA='country:IND', cmpEntityB='country:RUS',
                                         cmpMetric=metric, cmpBasis=basis, cmpYearA=2004, cmpYearB=2014, cmpYearC=2024))


CASES = {
    'M01': (movement('nominal_current', 'level'), 'overview'),
    'M02': (movement('nominal_current', 'level'), 'common'),
    'M03': (movement('inflation_cpi', 'cpi_inflation_average'), 'period'),
    'M04': (movement('inflation_cpi', 'cpi_inflation_average'), 'evidence'),
    'M05': (movement('inflation_deflator', 'deflator_annual'), 'chart'),
    'M06': (movement('inflation_deflator', 'deflator_average'), 'overview'),
    'M07': (movement('inflation_deflator', 'deflator_cumulative'), 'period'),
    'M08': (movement('exports_current', 'exp_period_total'), 'chart'),
    'M09': (movement('fx_official', 'fx_period_change'), 'overview'),
    'M10': (movement('remittances_received', 'remit_period_cumulative'), 'period'),
    'C01': (compare('inflation_cpi_index', 'compare:absolute_change'), 'basis'),
    'C02': (compare('fdi_inflows_pct_gdp', 'fdigdp_period_cumulative_share'), 'compare'),
    'C03': (compare('current_account', 'ca_annual_gdp'), 'compare'),
    'C04': (compare('current_account', 'ca_average_gdp'), 'compare'),
    'C05': (compare('current_account', 'ca_cumulative_share'), 'compare'),
    'C06': (compare('reserves_ex_gold', 'res_import_coverage'), 'compare'),
    'C07': (compare('remittances_received', 'remit_cumulative_intensity'), 'compare'),
    'C08': (compare('current_account', 'compare:period_total_growth'), 'compare'),
    'U01': (compare('current_account', 'ca_annual_gdp'), 'failure'),
    'U02': ('/overview/?country=IND&metric=nominal_current&year=2025', 'loading'),
    'O01': ('/overview/?country=IND&metric=population_total&year=2025', 'history'),
    'U03': (movement('nominal_current', 'level'), 'coverage'),
    'U04': (movement('nominal_current', 'level'), 'decomposition'),
    'P01': ('/public-data/', 'docs'),
    'D01': ('/status/', 'status'),
    'Q-DATA': ('/data/?country=IND&metric=nominal_current&startYear=2004&endYear=2024', 'workspace'),
    'Q-RANK': ('/rank/?country=IND&metric=nominal_current&year=2024&rankSub=verify', 'workspace'),
    'Q-YOY': ('/yoy/?country=IND&metric=nominal_current&year=2024&yoySub=verify', 'workspace'),
    'Q-COVERAGE': ('/coverage/?country=IND&metric=nominal_current&year=2024', 'workspace'),
    'Q-AUDIT': ('/audit/?country=IND&metric=nominal_current&year=2024', 'workspace'),
}


def shot(page, locator, target):
    locator.evaluate("el => el.scrollIntoView({block:'center',inline:'nearest'})")
    locator.screenshot(path=target, timeout=20_000)


def section_shot(page, locator, target):
    locator.evaluate("el => {el.scrollIntoView({block:'start'});window.scrollBy(0,-120);}")
    page.screenshot(path=target)


def capture(page, base, case, phase, directory):
    url, action = CASES[case]
    requests_held = []
    if action == 'loading':
        page.route('**/api/years*', lambda route: requests_held.append(route))
    if action == 'failure':
        page.route('**/api/compare?*', lambda route: route.fulfill(status=500, json={'error': {'code':'INTERNAL_ERROR','message':'Controlled test failure'}}))
    page.goto(base + url, wait_until='domcontentloaded')
    if action == 'loading':
        loading = page.get_by_role('region', name='Data service status')
        expect(loading).to_be_visible(timeout=20_000)
        expect(loading).to_contain_text('Connecting to economic data')
        shot(page, loading, directory / f'{phase}-{case}.png')
        for route in requests_held: route.continue_()
        page.unroute('**/api/years*')
        expect(page.locator('.overview-history')).to_be_visible(timeout=45_000)
        return
    if action == 'failure':
        result = page.locator('#compare-results')
        expect(result.get_by_role('button',name='Retry')).to_be_visible(timeout=45_000)
        if phase == 'after': expect(result.get_by_role('alert')).to_contain_text('Controlled test failure')
        shot(page, result, directory / f'{phase}-{case}.png')
        return
    if action == 'docs':
        expect(page.locator('.public-document h1')).to_contain_text('Public Economic Data API')
        if phase == 'after':
            logo = page.locator('.document-brand img')
            page.wait_for_function("() => document.querySelector('.document-brand img')?.complete && document.querySelector('.document-brand img').naturalWidth > 0")
            awaitable = logo.evaluate('(el) => el.decode().then(() => ({width:el.clientWidth,height:el.clientHeight}))')
            assert awaitable['width'] >= 32 and awaitable['height'] >= 32
        header = page.locator('.public-document header')
        page.screenshot(path=directory / f'{phase}-{case}-header.png')
        page.evaluate('scrollTo(0, 650)')
        page.wait_for_timeout(100)
        if phase == 'after':
            assert header.bounding_box()['y'] >= -1
            expect(header.get_by_role('button')).to_be_visible()
        page.screenshot(path=directory / f'{phase}-{case}-scrolled.png')
        if phase == 'after':
            page.locator('.document-nav > summary').click()
            expect(page.locator('.document-nav nav')).to_be_visible()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth+1')
            page.locator('.document-nav > summary').click()
            old = page.evaluate('document.documentElement.dataset.theme') or 'light'
            header.get_by_role('button').click()
            expected = 'light' if old == 'dark' else 'dark'
            assert page.evaluate('localStorage.getItem("wdi-theme")') == expected
            page.reload(wait_until='domcontentloaded')
            assert (page.evaluate('document.documentElement.dataset.theme') or 'light') == expected
            page.goto(base+'/overview/?country=IND&metric=nominal_current&year=2025', wait_until='domcontentloaded')
            expect(page.locator('.theme-toggle')).to_be_visible()
            assert (page.evaluate('document.documentElement.dataset.theme') or 'light') == expected
        return
    if action == 'status':
        expect(page.get_by_text('Current dataset', exact=True)).to_be_visible(timeout=45_000)
        if phase == 'after':
            expect(page.get_by_text('Serving database', exact=True)).to_be_visible()
            expect(page.get_by_text('Database synchronization', exact=False)).to_have_count(0)
        if phase == 'after' and os.environ.get('CACHE_TTL_HOURS'):
            ttl = float(os.environ['CACHE_TTL_HOURS'])
            status = page.request.get(base+'/api/data-status?readOnly=1').json()
            assert status['ttlHours'] == ttl
            assert status['refreshDue'] == (status['empty'] or status['ageHours'] is None or status['ageHours'] >= ttl)
            expect(page.locator('main')).to_contain_text(f'TTL {ttl:g} h')
        page.screenshot(path=directory / f'{phase}-{case}.png')
        return
    if action == 'workspace':
        main = page.locator('main')
        expect(main.get_by_role('heading').first).to_be_visible(timeout=45_000)
        page.wait_for_load_state('networkidle',timeout=45_000)
        if case == 'Q-AUDIT':
            expect(main).to_contain_text('World Bank data last updated',timeout=20_000)
            section_shot(page,main,directory / f'{phase}-{case}.png')
            return
        table=main.locator('.analytical-table:visible').first
        expect(table).to_be_visible(timeout=45_000)
        if phase=='after':
            assert table.evaluate("el=>el.clientWidth<=el.closest('main').clientWidth")
            assert table.locator('thead th.num').evaluate_all("items=>items.every(item=>['right','end'].includes(getComputedStyle(item).textAlign))")
        section_shot(page,table,directory / f'{phase}-{case}.png')
        table.evaluate('el=>el.scrollLeft=el.scrollWidth')
        page.wait_for_timeout(100)
        section_shot(page,table,directory / f'{phase}-{case}-table-scrolled.png')
        return
    if url.startswith('/compare'):
        result = page.locator('#compare-results, #compare-result, section').filter(has=page.get_by_role('heading', name='Result', exact=True)).last
        expect(result).to_be_visible(timeout=45_000)
        page.wait_for_load_state('networkidle', timeout=45_000)
        if action == 'basis':
            page.get_by_role('button', name='Basis', exact=True).click()
            expect(page.get_by_role('listbox')).to_be_visible()
            if phase == 'after': assert not page.get_by_role('option', name='Annual CPI index', exact=True).count()
            page.screenshot(path=directory / f'{phase}-{case}.png')
        else:
            if phase == 'after':
                expect(result).to_contain_text('India vs Russian Federation')
                assert 'INTERNAL_ERROR' not in result.inner_text()
                if case == 'C08': expect(result).to_contain_text(re.compile('negative base|negative',re.I))
            section_shot(page, result, directory / f'{phase}-{case}.png')
            if phase == 'after' and case == 'C02':
                evidence = result.get_by_text('Show 10 required annual observations and source legs',exact=True).first
                evidence.click()
                table = result.locator('.compare-interval-inputs[open] table').first
                expect(table).to_be_visible()
                assert table.locator('tbody tr').count() == 20
                shot(page, table, directory / f'{phase}-{case}-sources.png')
            if phase == 'after' and result.get_by_role('button',name='Annual trajectory').count():
                result.get_by_role('button',name='Annual trajectory').first.click()
                chart = result.locator('.annual-plot-layout').first
                expect(chart).to_be_visible()
                shot(page, chart, directory / f'{phase}-{case}-annual.png')
        return
    if action == 'history':
        chart = page.locator('.overview-history .annual-plot-layout').first
        expect(chart).to_be_visible(timeout=45_000)
        scroller = chart.locator('.annual-plot-scroll')
        scroller.press('End')
        scroller.press('ArrowLeft')
        scroller.press('ArrowLeft')
        if phase == 'after':
            readout = chart.locator('.annual-tooltip')
            expect(readout).to_contain_text('2023')
            expect(readout).to_contain_text(re.compile(r'\d+\.\d+B people'))
        shot(page, chart, directory / f'{phase}-{case}.png')
        return
    expect(page.get_by_role('tab', name='Overview', exact=True)).to_be_visible(timeout=45_000)
    if action == 'common':
        page.get_by_role('button', name='Like-for-like', exact=True).click()
    if action in ('coverage','decomposition'):
        page.get_by_role('tab', name='Universe & coverage' if action == 'coverage' else 'Decomposition').click()
        if action == 'coverage':
            outside = page.get_by_role('button', name='Show outside economy details', exact=False)
            outside.click()
            expanded = page.get_by_role('button',name='Hide outside economy details',exact=False)
            expect(expanded).to_have_attribute('aria-expanded','true')
            section_shot(page,expanded,directory / f'{phase}-{case}-outside.png')
            expanded.click()
            common = page.get_by_role('button',name='Show common economies',exact=False)
            common.click()
            expanded_common = page.get_by_role('button',name='Hide common economies',exact=False)
            expect(expanded_common).to_have_attribute('aria-expanded','true')
            section_shot(page,expanded_common,directory / f'{phase}-{case}-common.png')
            expanded_common.click()
    if action in ('chart','period','evidence'):
        card = page.locator('.chart-card').first
        expect(card).to_be_visible(timeout=45_000)
        if action == 'evidence':
            card.locator('.chart-data-fallback > summary').first.click()
            if phase == 'after':
                assert card.locator('thead th.num').evaluate_all("cells=>cells.every(cell=>['right','end'].includes(getComputedStyle(cell).textAlign))")
        elif action == 'period':
            plot = card.locator('.recharts-surface, .annual-region-svg').first
            box = plot.bounding_box()
            position = {'x': min(220, box['width'] * 0.45), 'y': min(80, box['height'] / 2)}
            if page.viewport_size['width'] <= 768: plot.tap(position=position)
            else: plot.hover(position=position)
            page.wait_for_timeout(200)
            if phase == 'after' and plot.locator('.recharts-tooltip-cursor').count():
                cursor = plot.locator('.recharts-tooltip-cursor')
                assert cursor.evaluate("el => Number(getComputedStyle(el).fillOpacity) <= 0.15 || getComputedStyle(el).fill === 'none'")
        if case == 'M05' and card.locator('.annual-plot-scroll').count():
            scroll = card.locator('.annual-plot-scroll').first
            scroll.press('Home')
            for _ in range(14): scroll.press('ArrowRight')
            expect(card.locator('.annual-tooltip')).to_contain_text('2018')
        shot(page, card, directory / f'{phase}-{case}.png')
        if phase == 'after' and case in ('M05','M07','M10'):
            picker = card.get_by_role('button', name='Inspect series',exact=True)
            expect(picker).to_be_visible()
            picker.click()
            choice = page.get_by_role('option', name=re.compile('Peer median|Other-economy average') if case=='M10' else 'India', exact=case!='M10')
            choice.first.click()
            expect(card).to_contain_text('Focused view')
            shot(page,card,directory / f'{phase}-{case}-focused.png')
        if phase == 'after' and case == 'M08':
            card.get_by_role('button',name='Annual trajectory',exact=True).click()
            expect(card.locator('.annual-plot-layout')).to_be_visible()
            expect(card).to_contain_text('Running results from 2004')
            shot(page,card,directory / f'{phase}-{case}-annual.png')
    else:
        target = page.locator('[role="tabpanel"]:visible').first
        if not target.count(): target = page.locator('main')
        if case in ('M01','M02') and phase == 'after':
            tables=target.locator('.analytical-table-shell')
            expect(tables.nth(1)).to_be_visible()
            assert tables.nth(1).bounding_box()['y'] - sum(tables.nth(0).bounding_box()[k] for k in ('y','height')) >= 8
            section_shot(page,tables.nth(0),directory / f'{phase}-{case}.png')
        else: section_shot(page,target,directory / f'{phase}-{case}.png')
    print(case, ' '.join(page.locator('main').inner_text().split())[:450], flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--base')
    target.add_argument('--snapshot', type=Path)
    parser.add_argument('--phase', required=True, choices=('before','after'))
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--width', type=int, default=1440)
    parser.add_argument('--theme', choices=('light','dark'), default='dark')
    parser.add_argument('--case', action='append', choices=CASES)
    args = parser.parse_args()
    if args.base: assert args.base.startswith('http://127.0.0.1:')
    directory = args.output / f'{args.width}-{args.theme}'
    directory.mkdir(parents=True, exist_ok=True)
    failed = []
    with (nullcontext(args.base) if args.base else fixture_url(args.snapshot)) as base, sync_playwright() as p:
        browser = p.chromium.launch()
        for case in args.case or CASES:
            page = browser.new_page(viewport={'width': args.width, 'height': 1000}, color_scheme=args.theme,
                                    has_touch=args.width <= 768, is_mobile=args.width <= 768)
            page.add_init_script(f"if(!localStorage.getItem('wdi-theme')) localStorage.setItem('wdi-theme','{args.theme}')")
            page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(base + '/') else route.abort())
            try:
                capture(page, base, case, args.phase, directory)
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                print('PASS',case,flush=True)
            except Exception as error:
                failed.append(case)
                print('FAIL',case,str(error)[:1800],flush=True)
                page.screenshot(path=directory / f'{args.phase}-{case}-failure.png')
            finally:
                page.close()
        browser.close()
    if failed: raise SystemExit('Unverified cases: ' + ', '.join(failed))


if __name__ == '__main__':
    main()
