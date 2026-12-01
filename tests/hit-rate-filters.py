"""Offline cross-sport hit-rate filtering, cards/table parity and saved rules."""
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
import runpy
import sys
import tempfile
from threading import Thread

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
HARNESS = runpy.run_path(str(ROOT / 'tests/filter-window.py'))
PERIODS = ['szn', 'L5', 'L10', 'L20', 'lyr']
NAMES = ['over match', 'under match', 'low season', 'high recent', 'zero rate', 'missing history', 'empty history', 'legacy season']


def payload_for(name):
    sport = ('nfl' if name in ['nfl', 'tds', 'tds2', 'ftd'] else
             'mlb' if name in ['mlb', 'strikeouts', 'dingers', 'dingers2', 'charts'] else
             name if name in ['wnba', 'ncaab'] else 'nba')
    prop = {'threes': '3ptm', 'mlb': 'hits', 'strikeouts': 'k', 'dingers': 'hr',
            'dingers2': 'hr', 'charts': 'hr', 'nfl': 'rec', 'tds': 'attd',
            'tds2': 'attd', 'ftd': 'ftd'}.get(name, 'pts')
    team, opp = ('phi', 'dal') if sport == 'nfl' else ('nyy', 'bos') if sport == 'mlb' else ('bos', 'lal')
    game = f'{team} @ {opp}'
    rows = []
    for player in NAMES:
        rate = 0 if player == 'zero rate' else 40 if player == 'low season' else 80
        rates = {period: {'p': rate, 'w': rate / 10, 't': 10} for period in PERIODS + ['career', 'bvt']}
        rates['L10'] = {'p': 100 if player == 'high recent' else 60, 't': 10}
        if player == 'missing history':
            rates = {}
        if player == 'empty history':
            rates = {period: {'p': 0, 'w': 0, 't': 0} for period in rates}
        row = dict(player=player, sport=sport, prop=prop, handicap='1.5' if name in ['tds2', 'dingers2'] else '0.5',
                   team=team, opp=opp, game=game, dt='2099-10-01', under=player == 'under match',
                   ouIdx=int(player == 'under match'), pos='WR' if sport == 'nfl' else 'C',
                   book='fd', line=150, bookOdds={'fd': '150/-175', 'dk': '145/-170',
                                                'pn': '130/-155', 'circa': '135/-160'},
                   liquidity={}, links={}, logs=[], hitRates=rates, snaps=[],
                   teamTotal=27, avgMin=30, oppRank={}, percs={}, batter_percs={},
                   pitcherData={}, savant={}, homerLogs={'pa': {}}, weather={}, bpp='0%', pitcher='test pitcher')
        if row['under']:
            row['bookOdds']['fd'] = '150/-135'  # Keep the Under eligible for Outliers cards too.
        if player == 'legacy season':
            del rates['szn']
            row['hitRate'] = 80
        rows.append(row)
    return {'data': rows, 'props': [prop], 'games': [game], 'updated': {},
            'times': {game: '2099-10-01T23:00:00Z'}}


server = ThreadingHTTPServer(('127.0.0.1', 0), partial(HARNESS['QuietHandler'], directory=str(ROOT)))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True, args=[
            '--disable-logging', f'--log-file={Path(tempfile.gettempdir()) / "hit-rate-filters.log"}'])
        cases = [(name, 1440) for name in ['nba', 'pts', 'threes', 'mlb', 'strikeouts', 'nfl',
                                         'tds', 'tds2', 'ftd', 'outliers', 'wnba', 'ncaab',
                                         'dingers', 'dingers2', 'charts']]
        cases += [(name, 390) for name in ['nba', 'nfl', 'mlb', 'outliers']]
        if len(sys.argv) > 1:
            cases = [(name, width) for name, width in cases if name in sys.argv[1:]]
        for name, width in cases:
            page = browser.new_page(viewport={'width': width, 'height': 900})
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            HARNESS['mock_page'](page)
            payload = payload_for(name)
            page.route('**/api/**', lambda route: route.fulfill(json=payload))
            view = 'mobile' if width == 390 else 'compact'
            page.goto(f'http://localhost:{server.server_port}/{name}.html?view={view}&devig=pn-circa&weight=1-1&ou=ou')
            page.wait_for_function("document.getElementById('data-status')?.hidden === true")

            def expect_names(expected):
                expression = """(CURRENT_VIEW === 'mobile'
                    ? [...document.querySelectorAll('#card-container .data-card')].map(card => card.playerLinesData.player)
                    : TABLE.getData('active').map(row => row.player)).sort()"""
                try:
                    page.wait_for_function(f'expected => JSON.stringify({expression}) === JSON.stringify(expected)', arg=sorted(expected))
                except Exception as error:
                    state = page.evaluate('({PAGE, OU, DEVIG, MIN, props:getOptions("prop-options"), rows:RES?.data?.map(r=>({player:r.player, ev:r.ev, book:r.book}))})')
                    raise AssertionError((name, width, expected, page.evaluate(expression), errors, state)) from error

            def rule(period, cmp, value):
                HARNESS['open_window'](page)
                page.get_by_role('button', name='Add hit-rate rule', exact=True).click()
                row = page.locator('#fb-hitrate-rows .fb-stat-row').last
                row.locator('.fb-stat-field').select_option(period)
                row.locator('.fb-stat-cmp').select_option(cmp)
                row.locator('.fb-stat-value').fill(str(value))

            def action(function):
                HARNESS['action'](page, function)

            expect_names(NAMES)
            assert page.locator('#fb-hitrate-enabled').count() == 1, name
            initial_props = HARNESS['prop_state'](page)
            rule('szn', 'gte', 70)
            choices = page.locator('#fb-hitrate-rows .fb-stat-field option').evaluate_all('(options) => options.map(o => o.value)')
            expected_periods = ['szn', 'lyr'] if name == 'ncaab' else PERIODS.copy()
            if name in ['nba', 'pts', 'threes', 'outliers']:
                expected_periods += ['career', 'bvt']
            assert choices == expected_periods, (name, choices)
            expect_names(NAMES)  # Drafts must wait for Apply.
            action('applyFilterBuilder')
            expect_names(['over match', 'under match', 'high recent', 'legacy season'])
            if 'L10' in choices:
                rule('L10', 'lte', 60)
            else:
                rule('lyr', 'gte', 70)
            action('applyFilterBuilder')
            matches = ['over match', 'under match', 'legacy season']
            if name == 'ncaab':
                matches += ['high recent']
            expect_names(matches)
            assert HARNESS['prop_state'](page) == initial_props
            HARNESS['check_layout'](page, width, 900)

            if name in ['nba', 'nfl', 'mlb', 'outliers']:
                if 'bvt' in choices:
                    rule('bvt', 'gte', 80)
                    action('applyFilterBuilder')
                    expect_names(matches)
                page.evaluate("changeView(CURRENT_VIEW === 'mobile' ? 'compact' : 'mobile')")
                expect_names(matches)
                HARNESS['setup_profile'](page)
                HARNESS['open_window'](page)
                page.locator('#fb-name-input').fill('Hit rate rules')
                action('saveFilterBuilder')
                page.wait_for_function('filterWrites.length === 1')
                saved = page.evaluate('CURR_USER.metadata[`${PAGE}-savedFilters`][0].config.hitRate')
                assert saved['enabled'] and len(saved['rows']) >= 2
                action('clearFilterBuilder')
                expect_names(NAMES)
                page.locator('#fb-saved-select').select_option('0')
                expect_names(matches)

            action('clearFilterBuilder')
            expect_names(NAMES)
            assert not page.locator('#fb-hitrate-enabled').is_checked()
            assert page.locator('#fb-hitrate-rows .fb-stat-row').count() == 0
            rule('szn', 'lte', 0)
            action('applyFilterBuilder')
            expect_names(['zero rate'])  # Empty and missing histories must not count as zero.
            assert errors == [], (name, errors)
            print(f'{name} {width}px: periods, draft/apply/clear, combined rates, zero/missing history passed', flush=True)
            page.close()

        # NBA first basket shares markup with props, but does not display hit rates.
        page = browser.new_page()
        HARNESS['mock_page'](page)
        page.goto(f'http://localhost:{server.server_port}/fb.html')
        page.wait_for_function("document.getElementById('data-status')?.hidden === true")
        assert page.locator('#fb-hitrate-enabled').count() == 0
        page.close()
        browser.close()
finally:
    server.shutdown()
    server.server_close()
