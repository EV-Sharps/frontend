"""Offline checks for the watchlist, sportsbook defaults, odds refresh and card sharing."""
from pathlib import Path
from tempfile import TemporaryDirectory
import runpy
import unittest
from playwright.sync_api import expect

ROOT = Path(__file__).resolve().parents[1]
fixtures = runpy.run_path(str(ROOT / 'tests/ncaab-page.py'))
profile = runpy.run_path(str(ROOT / 'tests/profile-table-scale.py'))


class DashboardWorkflow(unittest.TestCase):
    setUpClass = classmethod(fixtures['NcaabTests'].setUpClass.__func__)
    tearDownClass = classmethod(fixtures['NcaabTests'].tearDownClass.__func__)
    setUp = fixtures['NcaabTests'].setUp
    tearDown = fixtures['NcaabTests'].tearDown
    open = fixtures['NcaabTests'].open

    def test_rollover(self):
        page = self.page
        page.clock.set_fixed_time('2026-12-15T23:59:00Z')
        self.open('compact')
        fixtures['HARNESS']['setup_profile'](page)
        page.evaluate("""() => {
            const pick = {sport:'nfl', player:'test player', prop:'rec', game:'buf @ mia'};
            const saved = {...pick, ...savedPlayTiming({...pick, start:'2026-12-16T00:30:00Z'}, 'nfl')};
            const future = {...pick, ...savedPlayTiming({...pick, start:'2026-12-23T01:00:00Z'}, 'nfl')};
            CURR_USER.metadata = {watchlist:[saved, future], bets:[saved, future]};
        }""")
        for time in ['2026-12-16T00:01:00Z', '2026-12-16T09:59:00Z']:
            page.clock.set_fixed_time(time)
            self.assertFalse(page.evaluate('pruneSavedPlays()'))
        page.clock.set_fixed_time('2026-12-16T10:01:00Z')
        games = [{'start':'2026-12-16T00:30:00Z', 'status':{'state':'in'}}]
        page.route('**/api/nfl-tracker', lambda route: route.fulfill(json={'data': games}))
        self.assertFalse(page.evaluate('pruneSavedPlays()'))
        games[0]['status']['state'] = 'post'
        self.assertTrue(page.evaluate('pruneSavedPlays()'))
        for field in ['bets', 'watchlist']:
            self.assertEqual(page.evaluate(f'CURR_USER.metadata.{field}.map(r => r.gameDay)'), ['2026-12-22'])
        self.assertEqual(page.evaluate("slateDay(Date.parse('2026-07-04T08:59:00Z'))"), '2026-07-03')
        self.assertEqual(page.evaluate("slateDay(Date.parse('2026-07-04T09:00:00Z'))"), '2026-07-04')
        # A page left open reloads account state before pruning, even if the tab was hidden overnight.
        page.evaluate("""() => {
            const latest = structuredClone(CURR_USER.metadata);
            latest.watchlist.push({player:'second player', gameDay:'2026-12-30', sport:'nfl'});
            const from = SB.from;
            SB.from = table => ({...from(table), select: () => ({eq: () => ({
                maybeSingle: async () => ({data:{metadata:latest}})
            })})});
            schedulePlayRollover();
        }""")
        page.clock.set_fixed_time('2026-12-23T11:00:00Z')
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_function("CURR_USER.metadata.watchlist[0]?.player === 'second player' && CURR_USER.metadata.bets.length === 0")

    def test_signed_out_dashboard_preview_is_local_only(self):
        page = self.page
        origin = f'http://localhost:{self.server.server_port}'
        page.unroute('**/auth.js')
        page.route('https://cdn.jsdelivr.net/**', lambda route: route.fulfill(
            content_type='application/javascript',
            body='window.supabase = {createClient: () => ({auth: {getSession: async () => ({data: {session: null}})}})};'))
        page.set_viewport_size({'width': 390, 'height': 844})
        page.goto(origin + '/dashboard.html')
        expect(page.locator('#dash-content')).to_be_visible()
        expect(page.locator('#dash-date')).to_contain_text('Sample data')
        expect(page.locator('#dash-plays a')).to_have_count(3)
        expect(page.locator('#dash-bets a')).to_have_count(1)
        expect(page.locator('#dash-recent a')).to_have_count(2)
        page.get_by_role('button', name='Browse pages').click()
        expect(page.locator('#page-picker-panel')).to_be_visible()
        page.keyboard.press('Escape')
        expect(page.locator('#page-picker-panel')).to_be_hidden()
        page.locator('#dash-clear').click()
        expect(page.locator('#dash-recent a')).to_have_count(0)
        self.assertTrue(page.evaluate("!CURR_SESSION && !CURR_USER && !localStorage.getItem('cached_profile')"))
        self.assertTrue(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'))

        # Serve the same files under a non-loopback browser origin without contacting a remote server.
        page.route('http://dashboard.test/**', lambda route: route.continue_(
            url=route.request.url.replace('http://dashboard.test', origin)))
        page.goto('http://dashboard.test/dashboard.html')
        expect(page.locator('#dash-status')).to_contain_text('Sign in to see your dashboard')
        expect(page.locator('#dash-content')).to_be_hidden()
        expect(page.locator('#dash-plays a')).to_have_count(0)

    def test_profile_dashboard(self):
        page = self.page
        origin = f'http://localhost:{self.server.server_port}'
        meta = {'page_favorites':['ncaab','nfl'], 'ncaab-savedFilters':[{'name':'My setup', 'config':{}}],
                'watchlist':[{'player':'test guard', 'prop':'pts', 'sport':'ncaab', 'page':'ncaab',
                              'gameDay':'2099-11-02','quote':{'game':'duke @ unc','under':False,'handicap':20.5,'book':'fd','odds':200}}]}
        profile['mock_page'](page, meta)
        page.goto(origin + '/profile.html')
        page.locator('#my-sportsbooks summary').click()
        page.locator('#books-clear').click()
        page.locator('#profile-book-list input[value=fd]').check()
        page.locator('#profile-save').click()
        expect(page.locator('#profile-save-status')).to_have_attribute('data-tone','success')
        self.assertEqual(page.evaluate('CURR_USER.metadata.sportsbooks'), ['fd'])
        page.set_viewport_size({'width': 390, 'height': 844})
        page.goto(origin + '/dashboard.html')
        expect(page.locator('#dash-date')).not_to_contain_text('Sample data')
        expect(page.locator('#dash-favorites a')).to_have_count(2)
        expect(page.locator('#dash-plays')).to_contain_text('20.5')
        self.assertTrue(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'))
        fixtures['HARNESS']['mock_page'](page)
        page.route('**/api/ncaab*', lambda route: route.fulfill(json=fixtures['payload']()))
        page.set_viewport_size({'width': 1280, 'height': 900})
        page.locator('#dash-presets a').click()
        page.wait_for_function("document.getElementById('data-status')?.hidden === true")
        expect(page.locator('#fb-name-input')).to_have_value('My setup')
        self.assertEqual(page.evaluate("getExcludedBooks().includes('fd')"), False)
        self.assertEqual(page.evaluate("getExcludedBooks().includes('dk')"), True)
        page.evaluate("CURR_USER.metadata['ncaab-exclude']=['fd']; initExcluded()")
        self.assertEqual(page.evaluate("getExcludedBooks()"), ['fd'])
        page.locator('#exclude-dd .chkdd-btn').click()
        page.get_by_role('button', name='Use profile', exact=True).click()
        self.assertTrue(page.evaluate("getExcludedBooks().includes('dk')"))
        page.keyboard.press('Escape')
        page.locator('#table .tabulator-col[tabulator-field="player"] input').first.fill('guard')
        page.wait_for_function("dashboardSearchHistory()[0]?.query === 'guard'")
        profile['mock_page'](page, meta)
        page.goto(origin + '/dashboard.html')
        expect(page.locator('#dash-recent a')).to_contain_text('guard')
        fixtures['HARNESS']['mock_page'](page)
        page.route('**/api/ncaab*', lambda route: route.fulfill(json=fixtures['payload']()))
        page.locator('#dash-recent a').click()
        page.wait_for_function("document.getElementById('data-status')?.hidden === true && TABLE.getHeaderFilters().some(f => f.field === 'player' && f.value === 'guard')")

    def test_lines_refresh_and_share(self):
        page = self.page
        data = fixtures['payload']()
        data['data'].append(dict(data['data'][0], under=True))
        page.route('**/api/ncaab*', lambda route: route.fulfill(json=data))
        self.open('compact')
        fixtures['HARNESS']['setup_profile'](page)
        page.evaluate('refreshWatchlistStars()')
        stars = page.locator('#table .watchlist-star[data-player="test guard"][data-prop="pts"]')
        expect(stars).to_have_count(3)
        stars.first.click()
        expect(page.locator('#table .watchlist-star[aria-pressed=true]')).to_have_count(1)
        stars.nth(1).click()
        stars.nth(2).click()
        self.assertEqual(len(page.evaluate('CURR_USER.metadata.watchlist')), 3)
        stars.first.click()
        self.assertEqual(len(page.evaluate('CURR_USER.metadata.watchlist')), 2)
        data['data'][0]['bookOdds'] = {**data['data'][0]['bookOdds'], 'fd':'250/-300'}
        page.evaluate('fetchProps()')
        expect(page.locator('#table .tabulator-cell[tabulator-field="bookOdds.fd"]').filter(
            has_text='250/-300').first).to_be_attached()
        page.evaluate("showCardModal(RES.data[0])")
        modal = page.locator('#card-modal-inner')
        page.set_viewport_size({'width': 390, 'height': 844})
        expect(modal.locator('.book-odd-item:has(img[alt="fd"]) .book-odd-value')).to_contain_text('250/-300')
        expect(page.locator('.quote-move')).to_have_count(0)
        modal.locator('[data-card-share]').click()
        preview = page.locator('.share-card-dialog')
        expect(preview).to_be_visible()
        expect(preview.locator('canvas')).to_have_attribute('width','1080')
        self.assertTrue(preview.evaluate('el=>el.scrollWidth <= el.clientWidth+1'))
        with TemporaryDirectory() as directory:
            with page.expect_download() as result:
                preview.get_by_text('Download PNG').click()
            png = Path(directory) / 'card.png'
            result.value.save_as(str(png))
            self.assertTrue(png.read_bytes().startswith(b'\x89PNG'))
        preview.get_by_role('button', name='Close preview').click()
        expect(modal).to_be_visible()
        saved = page.evaluate('CURR_USER')
        page.goto(f'http://localhost:{self.server.server_port}/tracker.html')
        page.wait_for_function('WATCHLIST_TABLE !== null && trackerFetchPending === null')
        fixtures['HARNESS']['setup_profile'](page)
        page.evaluate('user => {CURR_USER=user; refreshWatchlist()}', saved)
        page.wait_for_function('WATCHLIST_TABLE.getData().length===2')
        removed = page.evaluate('WATCHLIST_TABLE.getRows()[0].getData()._watchlistQuote')
        page.locator('#watchlist-table .wl-remove').first.click()
        page.wait_for_function('WATCHLIST_TABLE.getData().length===1')
        remaining = page.evaluate('WATCHLIST_TABLE.getData()[0]._watchlistQuote')
        self.assertNotEqual((removed['handicap'], removed['under']), (remaining['handicap'], remaining['under']))


if __name__ == '__main__':
    unittest.main(verbosity=2)
