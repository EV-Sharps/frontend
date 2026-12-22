"""Offline NCAAB prediction markets, filters, Customize and line comparisons."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
import runpy
import tempfile
from threading import Thread
import unittest
from urllib.parse import parse_qsl, urlsplit

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
HARNESS = runpy.run_path(str(ROOT / 'tests/filter-window.py'))
BOOKS = ['circa', 'pn', 'fd', 'dk', 'b365', 'kal', 'nv', 'px', 'poly']


def payload():
    base = dict(sport='ncaab', game='duke @ unc', gameId='duke @ unc',
                dt='2099-11-02', team='duke', opp='unc', teamId='duke', oppId='unc',
                book='px', line=200, under=False, handicap=20.5, prop='pts',
                logs=[15, 22, 28], hitRate=67, hitRateLYR='', links={},
                hitRates={key: {'w': 2, 't': 3, 'p': 67, 'pushes': 0} for key in ('szn', 'L5', 'L10', 'L20')},
                bookOdds={book: '200/-250' for book in BOOKS},
                liquidity={book: [300, 25] for book in ['kal', 'nv', 'px', 'poly']})
    guard = dict(base, player='test guard')
    forward = dict(base, player='test forward', under=True,
                   liquidity={book: [25, 300] for book in ['kal', 'nv', 'px', 'poly']})
    away = dict(base, player='', prop='spread', handicap=3.5, logs=[], main=True)
    home = dict(away, team='unc', opp='duke', teamId='unc', under=True, handicap=-3.5,
                logs=[-5, 3.5, 10], historyLine=3.5, historyUnder=False, historyLabel='Point margin',
                hitRate=33, hitRates={key: {'w': 1, 't': 3, 'p': 33, 'pushes': 1} for key in ('szn', 'L5', 'L10', 'L20')})
    alternate = dict(away, handicap=4.5)
    moneyline = dict(away, prop='ml', handicap=0.5)
    rows = [guard, dict(guard, handicap=21.5), dict(guard, prop='reb', handicap=6.5),
            forward, away, home, alternate, moneyline]
    return dict(data=rows, games=['duke @ unc'], props=['pts', 'reb', 'spread', 'ml'],
                updated={book: '2099-11-02T12:00:00Z' for book in BOOKS},
                times={'duke @ unc': '2099-11-02T23:00:00Z'})


class NcaabTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), partial(HARNESS['QuietHandler'], directory=str(ROOT)))
        cls.thread = Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(headless=True, args=[
            '--disable-logging', f'--log-file={Path(tempfile.gettempdir()) / "ncaab-browser.log"}'])

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def setUp(self):
        self.page = self.browser.new_page(viewport={'width': 1440, 'height': 900})
        self.errors = []
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        HARNESS['mock_page'](self.page)
        self.page.route('**/api/ncaab*', lambda route: route.fulfill(json=deepcopy(payload())))

    def tearDown(self):
        self.page.close()
        self.assertEqual(self.errors, [])

    def open(self, view='table'):
        self.page.goto(f'http://localhost:{self.server.server_port}/ncaab.html?view={view}&devig=pn&weight=1')
        self.page.wait_for_function("document.getElementById('data-status')?.hidden === true && (CURRENT_VIEW === 'mobile' ? document.querySelector('#card-container .data-card') : TABLE.getData('active').length > 0)")
        auto = self.page.locator('.table-refresh-auto input')
        if auto.count():
            auto.uncheck()

    def test_mobile_matchup_names_only_show_above_expanded_game_logs(self):
        data = payload()
        game = 'maryland eastern shore @ st josephs'
        teams = dict(game=game, gameId='umes @ joes', awayTeamId='umes', homeTeamId='joes',
                     team='st josephs', teamId='joes', opp='maryland eastern shore', oppId='umes')
        data['data'] = [dict(data['data'][5], **teams), dict(data['data'][0], **teams),
                        dict(data['data'][4], prop='total', handicap=150.5)]
        data['games'].append(game)
        data['props'].append('total')
        data['times'][game] = data['times']['duke @ unc']
        self.page.route('**/api/ncaab*', lambda route: route.fulfill(json=data))
        self.page.set_viewport_size({'width': 320, 'height': 740})
        self.open('mobile')
        cards = self.page.locator('#card-container .data-card')
        expect(cards).to_have_count(3)
        expect(cards.locator('.college-card-matchup:visible')).to_have_count(0)
        for label in ('JOES Spread', 'Test Guard'):
            card = cards.filter(has=self.page.locator('.player-name', has_text=label))
            expect(card.locator('.player-prop-row .game-img')).to_have_count(2)
            expect(card.locator('.player-prop-row')).not_to_contain_text("Saint Joseph's")
            line = card.locator('.college-card-matchup')
            card.locator('.card-arrow-container').click()
            expect(line).to_be_visible()
            expect(line.locator('.college-card-schools')).to_have_text("Maryland Eastern Shore @ Saint Joseph's")
            expect(line.locator('time')).to_have_text('6:00 PM ET')
            expect(line.locator('.game-img')).to_have_count(2)
            expect(line.locator('strong')).to_have_text("Saint Joseph's")
            expect(card.locator('.college-card-matchup + .card-game-logs')).to_be_visible()
            self.assertTrue(line.evaluate('r => r.scrollWidth <= r.clientWidth && r.getBoundingClientRect().right <= innerWidth'))
            card.locator('.card-arrow-container').click()
            expect(line).to_be_hidden()
        total = cards.filter(has=self.page.locator('.player-name', has_text='Total'))
        total.locator('.card-arrow-container').click()
        expect(total.locator('.college-card-matchup')).to_be_visible()
        expect(total.locator('.college-card-schools')).to_have_text('Duke @ North Carolina')
        expect(total.locator('.college-card-matchup time')).to_have_text('6:00 PM ET')
        expect(total.locator('.college-card-matchup strong')).to_have_count(0)
        self.assertTrue(cards.locator('.player-prop-row').evaluate_all(
            '(rows) => rows.every(r => r.scrollWidth <= r.clientWidth && r.getBoundingClientRect().right <= innerWidth)'))

    def test_book_links_follow_the_selected_side_on_tables_and_cards(self):
        data = payload()
        data['data'] = [data['data'][0], data['data'][3]]
        for row in data['data']:
            row['links'] = {
                'b365': ['https://example.org/over', 'https://example.org/under'],
                'fd': 'https://sportsbook.fanduel.com/addToBetslip?a=1&b=2',
                'dk': {'url': 'invalid'},
                'pn': [None, 42],
            }
        self.page.route('**/api/ncaab*', lambda route: route.fulfill(json=data))
        for view in ('table', 'compact', 'mobile'):
            with self.subTest(view=view):
                self.open(view)
                mobile = view == 'mobile'
                rows = self.page.locator('#card-container .data-card' if mobile else '#table .tabulator-row')
                for player, side in [('test guard', 'over'), ('test forward', 'under')]:
                    row = rows.filter(has=self.page.locator(f'.watchlist-star[data-player="{player}"]'))
                    links = row.locator('.book-betslip-card' if mobile else '.odds-betslip-link')
                    expect(links).to_have_count(2)
                    self.assertCountEqual(links.evaluate_all('(els) => els.map(el => el.href)'), [
                        f'https://example.org/{side}', 'https://ny.sportsbook.fanduel.com/addToBetslip?a=1&b=2',
                    ])
                if mobile:
                    self.page.evaluate('refreshCardBookRows()')
                    expect(rows.locator('a.book-betslip-card[href="https://example.org/under"]')).to_have_count(1)

    def test_exchange_depth_is_lazy_and_only_on_exact_game_lines(self):
        data = payload()
        data['data'].append(dict(data['data'][4], prop='total', handicap=150.5))
        data['props'].append('total')
        now = datetime.now(timezone.utc)
        marker = dict(updated=(now - timedelta(seconds=5)).isoformat(),
                      expires_at=(now + timedelta(minutes=5)).isoformat())
        books = {book: marker for book in ('kal', 'nv', 'px')}
        data['mainDepthAvailable'] = {'duke @ unc': {
            'spread': {'3.5': books}, 'ml': {'0.5': books}, 'total': {'150.5': books}}}
        requests = []

        def depth(route):
            query = dict(parse_qsl(urlsplit(route.request.url).query))
            requests.append(query)
            names = ('over', 'under') if query['prop'] == 'total' else ('away', 'home')
            entry = dict(schema_version=1, market_id='test', prop=query['prop'], line=query['line'],
                         starts_at=query['start'], **marker, sides=[
                             dict(side=name, truncated=False, orders=[dict(probability=.4, stake_usd=40,
                                  opposite_stake_usd=60, payout_usd=100)]) for name in names])
            route.fulfill(json=dict(schemaVersion=1, **query, entry=entry))

        self.page.route('**/api/main-depth*', depth)
        self.page.route('**/api/ncaab*', lambda route: route.fulfill(json=deepcopy(data)))
        self.open('compact')
        expect(self.page.locator('#table .nv-depth-trigger')).to_have_count(8)
        self.assertFalse(requests)
        self.page.locator('#table .nv-depth-trigger[data-depth-book="kal"]').first.click()
        dialog = self.page.locator('#novig-depth-dialog')
        expect(dialog.locator('.nv-depth-chart-row')).to_have_count(2)
        expect(dialog.locator('.nv-depth-eyebrow')).to_contain_text('KALSHI')
        self.assertEqual((requests[0]['sport'], requests[0]['book']), ('ncaab', 'kal'))
        dialog.locator('.nv-depth-close').click()
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.open('mobile')
        expect(self.page.locator('#card-container .nv-depth-trigger')).to_have_count(8)
        self.page.locator('#card-container .nv-depth-trigger[data-depth-book="nv"]').first.click()
        expect(dialog.locator('.nv-depth-chart-row')).to_have_count(2)
        expect(dialog.locator('.nv-depth-eyebrow')).to_contain_text('NOVIG')
        self.assertEqual(requests[-1]['book'], 'nv')
        self.assertTrue(all(q['book'] in ('kal', 'nv') for q in requests))

    def test_game_market_stars_sync_with_cards_and_tracker(self):
        data = payload()
        data['data'].append(dict(data['data'][4], prop='total', handicap=150.5))
        data['props'].append('total')
        self.page.route('**/api/ncaab*', lambda route: route.fulfill(json=deepcopy(data)))
        self.open('compact')
        stars = self.page.locator('#table .watchlist-star')
        expect(stars).to_have_count(len(data['data']))
        expect(stars.first).to_be_disabled()
        HARNESS['setup_profile'](self.page)
        self.page.evaluate('refreshWatchlistStars()')
        choices = [('duke', 'spread'), ('unc', 'spread'), ('duke', 'ml'),
                   ('duke @ unc', 'total'), ('test guard', 'pts')]
        for player, prop in choices:
            star = self.page.locator(
                f'#table .watchlist-star[data-player="{player}"][data-prop="{prop}"]').first
            star.click()
            expect(star).to_have_attribute('aria-pressed', 'true')
        self.assertEqual(self.page.evaluate('filterWrites.length'), len(choices))
        self.assertEqual(self.page.evaluate('CURR_USER.metadata.watchlist.length'), len(choices))
        self.assertTrue(self.page.evaluate("CURR_USER.metadata.watchlist.every(w => w.page === 'ncaab' && w.sport === 'ncaab' && w.quote.game === 'duke @ unc')"))
        self.assertEqual(self.page.evaluate("CURR_USER.metadata.watchlist.find(w => w.player === 'unc').quote.handicap"), -3.5)
        expect(self.page.locator('#card-modal-overlay')).not_to_have_class('open')

        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.locator('#header-view-select').select_option('mobile')
        card_star = self.page.locator('#card-container .watchlist-star[data-player="unc"][data-prop="spread"]')
        expect(card_star).to_have_attribute('aria-pressed', 'true')
        card_star.click()
        expect(card_star).to_have_attribute('aria-pressed', 'false')
        self.page.locator('#header-view-select').select_option('compact')
        expect(self.page.locator('#table .watchlist-star[data-player="unc"][data-prop="spread"]')).to_have_attribute('aria-pressed', 'false')
        self.page.locator('#header-view-select').select_option('mobile')
        card_star.click()
        expect(card_star).to_have_attribute('aria-pressed', 'true')
        profile = self.page.evaluate('CURR_USER')

        self.page.goto(f'http://localhost:{self.server.server_port}/tracker.html')
        self.page.wait_for_function('WATCHLIST_TABLE !== null && trackerFetchPending === null')
        HARNESS['setup_profile'](self.page)
        self.page.evaluate('profile => { CURR_USER = profile; SB.rpc = async () => ({data: []}); }', profile)
        self.page.evaluate('fetchTrackerData()')
        self.page.wait_for_function('WATCHLIST_TABLE.getData().length === 5 && WATCHLIST_TABLE.getData().every(row => row.bookOdds)')
        rows = self.page.evaluate('WATCHLIST_TABLE.getData()')
        self.assertEqual({(row['player'], row['prop']) for row in rows}, set(choices))
        self.page.evaluate("removeFromWatchlist('duke', 'ncaab', 'ncaab', 'spread')")
        self.assertFalse(self.page.evaluate("isWatchlisted('duke', 'ncaab', 'ncaab', 'spread')"))
        self.assertTrue(self.page.evaluate("isWatchlisted('duke', 'ncaab', 'ncaab', 'ml')"))
        self.assertTrue(self.page.evaluate("isWatchlisted('unc', 'ncaab', 'ncaab', 'spread')"))

    def test_prediction_columns_filters_and_exclusions(self):
        self.open()
        for book in ['b365', 'kal', 'nv', 'px', 'poly']:
            self.assertTrue(self.page.evaluate('(book) => !!TABLE.getColumn(`bookOdds.${book}`)', book))
            expect(self.page.locator(f'#exclude-options input[value="{book}"]')).to_have_count(1)
            expect(self.page.locator(f'#book-options input[value="{book}"]')).to_have_count(1)
        cell = self.page.locator('.tabulator-row .tabulator-cell[tabulator-field="bookOdds.px"]').first
        expect(cell).to_contain_text('$300')
        expect(cell).to_contain_text('$25')
        HARNESS['open_window'](self.page)
        expect(self.page.locator('.fb-liquidity-rule')).to_have_count(3)
        self.page.locator('#fb-liquidity-ev-enabled').check()
        self.page.locator('#fb-liquidity-ev-book').select_option('px')
        self.page.locator('#fb-liquidity-ev-amount').fill('50')
        self.page.locator('button[onclick="applyFilterBuilder()"]').click()
        self.assertTrue(self.page.evaluate("TABLE.getData('active').every(row => row.liquidity.px[row.under ? 1 : 0] >= 50)"))
        HARNESS['open_window'](self.page)
        self.page.locator('#fb-liquidity-ev-book').select_option('poly')
        self.page.locator('button[onclick="applyFilterBuilder()"]').click()
        self.assertEqual(self.page.evaluate('FB_CONFIG.liquidityEV.book'), 'poly')
        self.page.keyboard.press('Escape')
        self.page.locator('#exclude-dd .chkdd-btn').click()
        self.page.locator('[data-exclude-prediction]').click()
        self.assertTrue(self.page.evaluate("['kal','nv','px','poly'].every(book => getExcludedBooks().includes(book))"))

    def test_customize_and_compact_keep_prediction_columns(self):
        self.open('compact')
        self.page.locator('#customize').click()
        for field in ['handicap', 'prop', 'opp', 'bookOdds_b365', 'bookOdds_kal', 'bookOdds_nv', 'bookOdds_px', 'bookOdds_poly']:
            expect(self.page.locator(f'#custom_{field}')).to_have_count(1)
        self.page.locator('#cx-column-search').fill('ProphetX')
        self.page.locator('#custom_bookOdds_px').uncheck()
        self.assertFalse(self.page.evaluate("TABLE.getColumn('bookOdds.px').isVisible()"))
        self.page.locator('#custom_bookOdds_px').check()
        self.assertTrue(self.page.evaluate("TABLE.getColumn('bookOdds.px').isVisible()"))
        self.page.locator('.cx-reorder').click()
        expect(self.page.locator('#col-reorder-modal')).to_be_visible()
        self.assertTrue(self.page.evaluate("createSharedColumnReorderModel(TABLE).items.some(item => item.fields.includes('bookOdds.px'))"))

    def test_player_and_game_comparisons_and_mobile_cards(self):
        self.open()
        self.page.locator('#table .player-lines-trigger').filter(has_text='Test Guard').first.click()
        expect(self.page.locator('#player-lines-prop option')).to_have_count(2)
        self.page.locator('#player-lines-prop').select_option('reb')
        expect(self.page.locator('#player-lines-dialog')).to_contain_text('$300')
        self.page.locator('.player-lines-close').click()
        self.page.evaluate("openPlayerLines(TABLE.getData().find(row => row.prop === 'spread' && row.under))")
        expect(self.page.locator('#player-lines-prop')).to_have_attribute('aria-label', 'Market for DUKE @ UNC')
        expect(self.page.locator('#player-lines-dialog tbody tr')).to_have_count(2)
        self.assertIn('duke', self.page.locator('#player-lines-legend').inner_text().lower())
        self.assertIn('unc', self.page.locator('#player-lines-legend').inner_text().lower())
        self.page.locator('.player-lines-close').click()
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.open('mobile')
        expect(self.page.locator('#card-container')).to_be_visible()
        self.page.screenshot(path=str(Path(tempfile.gettempdir()) / 'ncaab-cards.png'))
        self.page.locator('#card-container .player-lines-trigger').filter(has_text='Spread').first.click()
        expect(self.page.locator('#player-lines-dialog')).to_be_visible()
        self.assertTrue(self.page.evaluate("document.getElementById('player-lines-dialog').getBoundingClientRect().right <= innerWidth"))
        self.page.locator('.player-lines-close').click()
        self.page.locator('#filterbuilder-dd-button').click()
        HARNESS['check_layout'](self.page, 390)
        self.page.screenshot(path=str(Path(tempfile.gettempdir()) / 'ncaab-filters.png'))

    def test_old_profiles_receive_columns_and_new_hidden_choices_are_saved(self):
        self.open('compact')
        HARNESS['setup_profile'](self.page)
        self.page.evaluate("""() => {
            ENABLE_AUTH = true;
            CURR_USER.metadata = {ncaab:['ev','book','player','bookOdds_pn'], nba:['ev']};
            showHideUserTable(true);
        }""")
        for field in ['handicap', 'prop', 'opp', 'bookOdds.b365', 'bookOdds.kal', 'bookOdds.nv', 'bookOdds.px', 'bookOdds.poly']:
            self.assertTrue(self.page.evaluate('(field) => TABLE.getColumn(field).isVisible()', field), field)
        self.page.evaluate("CURR_USER.metadata['ncaab-line-column-version'] = 1; showHideUserTable(true)")
        self.assertFalse(self.page.evaluate("TABLE.getColumn('handicap').isVisible()"))
        self.page.locator('#customize').click()
        self.page.locator('#cx-column-search').fill('ProphetX')
        self.page.locator('#custom_bookOdds_px').uncheck()
        self.page.locator('#cx-column-search').fill('Opponent')
        self.page.locator('#custom_opp').uncheck()
        self.page.evaluate('saveTableSettings()')
        self.assertEqual(self.page.evaluate("CURR_USER.metadata['ncaab-columns-version']"), 1)
        self.assertEqual(self.page.evaluate('CURR_USER.metadata.nba'), ['ev'])
        self.page.evaluate('showHideUserTable(true)')
        self.assertFalse(self.page.evaluate("TABLE.getColumn('bookOdds.px').isVisible()"))
        self.assertFalse(self.page.evaluate("TABLE.getColumn('opp').isVisible()"))

    def test_history_columns_zero_rates_filter_and_saved_visibility(self):
        self.open()
        for field in ('logs', 'hitRate', 'hitRates.L5', 'hitRates.L10', 'hitRates.L20'):
            self.assertTrue(self.page.evaluate('(field) => TABLE.getColumn(field).isVisible()', field))
        self.assertEqual(self.page.evaluate("percentFormatterLYR({getValue:()=>0,getRow:()=>({getData:()=>({})})})"), '0%')
        expect(self.page.locator('.tabulator-row .game-log-chart').first).to_be_visible()
        HARNESS['open_window'](self.page)
        expect(self.page.locator('#fb-hitrate-enabled')).to_be_visible()
        self.page.locator('#fb-hitrate-enabled').check()
        self.page.locator('#fb-hitrate-rows select').first.select_option('L10')
        self.page.locator('#fb-hitrate-rows input').first.fill('50')
        self.page.locator('button[onclick="applyFilterBuilder()"]').click()
        self.assertTrue(self.page.evaluate("TABLE.getData('active').length > 0 && TABLE.getData('active').every(row => row.hitRates.L10.p >= 50)"))
        HARNESS['setup_profile'](self.page)
        self.page.evaluate("ENABLE_AUTH=true; CURR_USER.metadata={ncaab:['player','book']}; showHideUserTable(true)")
        self.assertTrue(self.page.evaluate("TABLE.getColumn('logs').isVisible() && TABLE.getColumn('hitRates.L10').isVisible()"))
        self.page.keyboard.press('Escape')
        self.page.locator('#customize').click()
        self.page.locator('#cx-column-search').fill('Last 10')
        self.page.locator('#custom_hitRates_L10').uncheck()
        self.page.evaluate('saveTableSettings()')
        self.assertEqual(self.page.evaluate("CURR_USER.metadata['ncaab-history-version']"), 1)
        self.page.evaluate('showHideUserTable(true)')
        self.assertFalse(self.page.evaluate("TABLE.getColumn('hitRates.L10').isVisible()"))

    def paired_payload(self):
        data = payload()
        row = data['data'][5]
        def rates(wins):
            return {k: dict(w=wins, t=2, p=wins*50, pushes=1) for k in ('szn', 'L5', 'L10', 'L20')}
        row.update(oppId='duke', scoreKey='unc', hitRate=50, hitRates=rates(1),
                   oppHistory=dict(scoreKey='duke', logs=[-5, -3.5, -4], historyLine=-3.5,
                                   historyUnder=True, hitRates=rates(2)))
        data['teamScores'] = {
            'unc': [['2099-10-01', 'abc', 64, 69], ['2099-10-02', 'xyz', None, None], ['2099-10-03', 'st', 75, 65]],
            'duke': [['2099-10-01', 'def', 70, 75], ['2099-10-02', 'ghi', None, None], ['2099-10-03', 'jkl', 65, 69]]}
        self.page.route('**/api/ncaab*', lambda route: route.fulfill(json=deepcopy(data)))

    def test_paired_history_scores_and_both_teams_filter(self):
        self.paired_payload()
        self.open('compact')
        table = self.page.locator('#table')
        button = table.locator('.nch-button')
        expect(button.locator('strong')).to_have_text(['UNC', 'vs DUKE'])
        expect(button.locator('.nch-hit')).to_have_count(3)
        expect(button.locator('.nch-push')).to_have_count(2)
        row = table.locator('.tabulator-row').filter(has=self.page.locator('.nch-button'))
        expect(row.locator('[tabulator-field="hitRates.L10"]')).to_contain_text('100%')
        button.click()
        dialog = self.page.locator('.nch-dialog')
        expect(dialog).to_be_visible()
        expect(dialog).to_contain_text('DUKE opponents -3.5')
        expect(dialog).to_contain_text('75–65')
        expect(dialog).to_contain_text('2/2 · 1 push')
        dialog.locator('select').select_option('lyr')
        expect(dialog.locator('section p')).to_have_count(2)
        self.page.keyboard.press('Escape')
        expect(dialog).to_have_count(0)
        HARNESS['open_window'](self.page)
        self.page.locator('#fb-hitrate-enabled').check()
        self.page.locator('#fb-hitrate-rows select').first.select_option('both:L10')
        self.page.locator('#fb-hitrate-rows input').first.fill('50')
        self.page.locator('button[onclick="applyFilterBuilder()"]').click()
        self.assertEqual(self.page.evaluate("TABLE.getData('active').map(r=>r.teamId)"), ['unc'])
        self.assertTrue(self.page.evaluate("""() => {
            const row = TABLE.getData('active')[0];
            const rule = FB_CONFIG.hitRate.rows[0];
            rule.cmp='lte'; rule.value='80';
            return !passesFilterBuilder(row) && !passesFilterBuilder({...row,oppHistory:{hitRates:{}}})
                && !passesFilterBuilder({...row,blurred:true});
        }"""))

    def test_mobile_paired_history(self):
        self.paired_payload()
        self.page.set_viewport_size({'width': 375, 'height': 812})
        self.open('mobile')
        card = self.page.locator('#card-container .data-card').filter(has=self.page.locator('.nch-card'))
        expect(card.locator('.college-card-matchup')).to_be_hidden()
        card.locator('.card-header').click(position={'x': 4, 'y': 4})
        expect(card.locator('.college-card-matchup + .nch-card')).to_be_visible()
        expect(card.locator('.college-card-schools')).to_have_text('Duke @ North Carolina')
        expect(card.locator('.college-card-matchup time')).to_have_text('6:00 PM ET')
        card.locator('.nch-button').click()
        dialog = self.page.locator('.nch-dialog')
        expect(dialog).to_be_visible()
        self.assertTrue(dialog.evaluate('el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth'))
        dialog.locator('button').click()
        expect(card.locator('.nch-card')).to_be_visible()

    def test_mobile_team_and_player_logs_use_correct_line_and_side(self):
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.open('mobile')
        self.page.evaluate("""() => {
            document.querySelectorAll('#card-container .data-card').forEach(card => {
                const row=card.playerLinesData;
                card.dataset.fixture = row.player === 'test guard' ? 'player' : row.prop==='spread' && row.under ? 'home' : '';
            });
        }""")
        for name in ('player', 'home'):
            card = self.page.locator(f'#card-container .data-card[data-fixture="{name}"]').first
            card.locator('.card-header').click(position={'x': 4, 'y': 4})
            expect(card.locator('.card-log-chart')).to_be_visible()
            expect(card.locator('.trend-row')).to_contain_text('L10')
            expect(card).not_to_contain_text('undefinedth')
            expect(card.locator('.card-game-logs')).to_have_attribute('aria-label', 'Player game logs' if name == 'player' else 'Team game logs')
            if name == 'home':
                expect(card.locator('.card-log-summary')).to_contain_text('Over 3.5')
                expect(card.locator('.card-log-summary')).to_contain_text('33% (1/3)')
                expect(card.locator('.card-log-note')).to_contain_text('Point margin')
                expect(card.locator('.game-log-bar.hit')).to_have_count(1)
                expect(card.locator('.game-log-bar.push')).to_have_count(1)
            self.assertTrue(card.locator('.card-game-logs').evaluate('(el) => el.getBoundingClientRect().right <= innerWidth'))


if __name__ == '__main__':
    unittest.main(verbosity=2)
