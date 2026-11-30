"""Offline regression for SZN with delayed reports, refreshes and season rollover."""
import csv
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright
from test_devig_public_browser import ROOT, sport_report


def main():
    state = {'payload': None}
    errors = []
    with TemporaryDirectory(prefix='devig-season-browser-') as output, sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True,
            args=['--disable-logging', f'--log-file={Path(output) / "chromium.log"}'])
        page = browser.new_page(viewport={'width': 390, 'height': 844})
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script("""
          window.EventSource = undefined;
          localStorage.removeItem('devig_results_price_source');
          const RealDate = Date;
          window.Date = class extends RealDate {
            constructor(...args) { super(...(args.length ? args : ['2026-10-16T12:00:00Z'])); }
            static now() { return RealDate.parse('2026-10-16T12:00:00Z'); }
          };
        """)

        def intercept(route):
            parsed = urlparse(route.request.url)
            if parsed.path == '/api/devig-results':
                route.fulfill(json=state['payload'])
            elif parsed.hostname == 'season-preview.test':
                name = parsed.path.lstrip('/')
                path = ROOT / name
                if '..' not in name and path.is_file():
                    route.fulfill(path=str(path))
                else:
                    route.fulfill(status=404, body='')
            else:
                route.fulfill(status=404, body='')

        page.route('**/*', intercept)
        for sport in ('nba', 'nhl', 'nfl'):
            state['payload'] = sport_report(sport)
            page.goto(f'https://season-preview.test/devig-results.html?sport={sport}')
            expect(page.locator('#report-content')).to_be_visible()
            page.select_option('#date-preset', 'season')
            expect(page.locator('#date-preset')).to_have_value('season')
            expect(page.locator('#date-start')).to_have_value('2026-07-01')
            expect(page.locator('#date-end')).to_have_value('2026-10-13')
            expect(page.locator('#summary-profit')).to_have_text('+8.70u')
            expect(page.locator('#filter-status')).to_contain_text('Showing available SZN results')
            expect(page.locator('#export')).to_be_enabled()
            expect(page.locator('#best-performers')).to_be_enabled()

            with page.expect_download() as downloaded:
                page.locator('#export').click()
            with Path(downloaded.value.path()).open(encoding='utf-8-sig', newline='') as stream:
                rows = list(csv.DictReader(stream))
            assert rows and all(row['start'] == '2026-07-01' and row['end'] == '2026-10-13' for row in rows)

            page.select_option('#price-source', 'opening')
            expect(page.locator('#date-preset')).to_have_value('season')
            expect(page.locator('#date-end')).to_have_value('2026-10-13')
            expect(page.locator('#export')).to_be_enabled()
            expect(page.locator('#summary-profit')).not_to_have_text('-')
            page.select_option('#price-source', 'archive')

            # The same SZN selection expands automatically as publication catches up.
            for report in (state['payload'], state['payload']['opening_report']):
                report['window']['end'] = '2026-10-15'
                report['window']['days'] = 107
            page.locator('#refresh').click()
            expect(page.locator('#date-end')).to_have_value('2026-10-15')
            expect(page.locator('#date-preset')).to_have_value('season')
            expect(page.locator('#filter-status')).to_be_hidden()

            # A narrower saved report still returns the available season, visibly partial.
            for report in (state['payload'], state['payload']['opening_report']):
                report['window']['start'] = '2026-10-10'
                report['window']['days'] = 6
            page.locator('#refresh').click()
            expect(page.locator('#date-start')).to_have_value('2026-10-10')
            expect(page.locator('#filter-status')).to_contain_text('2026-10-10 through 2026-10-15')
            expect(page.locator('#summary-profit')).to_have_text('+8.70u')

            page.locator('#date-start').fill('2026-07-01')
            page.locator('#date-start').dispatch_event('change')
            expect(page.locator('#date-preset')).to_have_value('custom')
            expect(page.locator('#filter-status')).to_contain_text('not fully available')
            expect(page.locator('#export')).to_be_disabled()

            # A previous-season report must never masquerade as current SZN.
            for report in (state['payload'], state['payload']['opening_report']):
                report['window'] = {'start': '2025-07-01', 'end': '2026-06-30'}
                report['cells'] = []
                report['best_cells'] = []
            page.locator('#refresh').click()
            expect(page.locator('#refresh')).to_be_enabled()
            page.select_option('#date-preset', 'season')
            expect(page.locator('#filter-status')).to_have_text('No published results are available for the current season yet.')
            expect(page.locator('#summary-profit')).to_have_text('-')
            expect(page.locator('#export')).to_be_disabled()
        assert not errors, errors
        browser.close()
    print('PASS: SZN delayed reports, partial starts, current-season boundaries, refresh, opening prices and CSV across NBA/NHL/NFL.')


if __name__ == '__main__':
    main()
