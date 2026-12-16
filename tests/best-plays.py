"""Offline Best Plays integration tests with the existing profile and server fixtures."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import runpy
import unittest
from zoneinfo import ZoneInfo

from playwright.sync_api import expect

ROOT = Path(__file__).resolve().parents[1]
fixtures = runpy.run_path(str(ROOT / 'tests/ncaab-page.py'))
profile = runpy.run_path(str(ROOT / 'tests/profile-table-scale.py'))


def report():
    now = datetime.now(timezone.utc)
    def stamp(minutes):
        return (now + timedelta(minutes=minutes)).isoformat()
    row = dict(sport='nba', feed='nba', game='bos @ mia', player='demo guard', prop='ast',
               handicap='5.5', under=False, main=False, start=stamp(120), book='fd', odds=125,
               net_decimal=2.25, ev=6.5, floor_ev=5.0, fair_odds=111, minimum_odds=118,
               reference_groups=3, reference_probabilities={'pn':.47,'circa':.475,'cz':.48},
               reference_age_minutes={'pn':1,'circa':1,'cz':1}, quote_updated=stamp(-1),
               link='https://example.org/offer')
    picks = [
        dict(row, book='dk', odds=140, net_decimal=2.4, floor_ev=9, link='javascript:alert(1)'),
        dict(row, book='kal', odds=130, net_decimal=2.21, floor_ev=4, handicap=5.5),
        row, dict(row, handicap=6.5, floor_ev=3),
        dict(row, under=True, floor_ev=2),
        dict(row, main=True, sport='nhl', feed='nhl_main', game='sea @ van', player='',
             prop='ml', handicap=None, under=True, floor_ev=6, start=stamp(70)),
        dict(row, player='other game', game='bos @ den', floor_ev=1.5, start=stamp(40)),
        dict(row, player='old quote', quote_updated=stamp(-11)),
        dict(row, player='old reference', reference_age_minutes={'pn':1,'circa':11,'cz':1}),
        dict(row, player='starting soon', start=stamp(3)),
        dict(row, player='worse than minimum', odds=110),
    ]
    return dict(date=now.astimezone(ZoneInfo('America/New_York')).date().isoformat(),
                generated_at=now.isoformat(), picks=picks,
                criteria=dict(timezone='America/New_York', max_age_minutes=10,
                              min_minutes_to_start=5, min_references=3))


class BestPlaysTests(unittest.TestCase):
    setUpClass = classmethod(fixtures['NcaabTests'].setUpClass.__func__)
    tearDownClass = classmethod(fixtures['NcaabTests'].tearDownClass.__func__)
    tearDown = fixtures['NcaabTests'].tearDown

    def setUp(self):
        fixtures['NcaabTests'].setUp(self)
        self.origin = f'http://localhost:{self.server.server_port}'
        self.page.set_viewport_size({'width':390,'height':844})
        self.page.set_default_timeout(6000)
        self.code = 200
        self.data = report()
        self.requests = []

    def signed_in(self, path='best-plays'):
        profile['mock_page'](self.page, {'sportsbooks':['fd','kal']})
        def respond(route):
            self.requests.append(route.request.headers.get('authorization'))
            route.fulfill(status=self.code, json=self.data)
        self.page.route('**/api/recommendations', respond)
        self.page.goto(self.origin + '/' + path + '.html')
        self.page.wait_for_selector('.bp-row')
        self.assertEqual(self.requests[0], 'Bearer offline-profile-fixture')

    def test_group_filter_compare_and_save(self):
        self.signed_in()
        page = self.page
        rows = page.locator('.bp-row')
        expect(rows).to_have_count(5)
        expect(page.locator('#bp-book')).to_have_value('mine')
        expect(rows.first).to_contain_text('VAN')
        expect(rows.nth(1)).to_contain_text('FanDuel')
        expect(rows.nth(1)).to_contain_text('Min +118')
        rows.nth(1).locator('.bp-open').click()
        expect(page.locator('.bp-offer')).to_have_count(2)
        expect(page.locator('.bp-offer').last).to_contain_text('Kalshi')
        expect(page.locator('.bp-action')).to_have_attribute('href', 'https://example.org/offer')
        page.keyboard.press('Escape')
        page.select_option('#bp-book','')
        expect(rows).to_have_count(5)
        expect(rows.first).to_contain_text('DraftKings')
        rows.first.locator('.bp-open').click()
        expect(page.locator('.bp-offer')).to_have_count(3)
        expect(page.locator('#bp-sheet a[href^="javascript"]')).to_have_count(0)
        page.locator('#bp-sheet .bp-star').click()
        expect(page.locator('#bp-sheet .bp-star')).to_have_attribute('aria-pressed','true')
        page.locator('#bp-close').click()
        expect(page.locator('.bp-row .bp-star[aria-pressed=true]')).to_have_count(1)
        saved = page.evaluate('CURR_USER.metadata.watchlist[0]')
        self.assertEqual(saved['page'],'nba')
        self.assertEqual(saved['quote'],dict(book='dk', odds=140, handicap=5.5, under=False, game='bos @ mia'))
        self.assertIn('gameDay',saved)
        page.select_option('#bp-book','mine')
        expect(rows.nth(1).locator('.bp-star')).to_have_attribute('aria-pressed','true')
        page.select_option('#bp-sort','time')
        expect(rows.first).to_contain_text('Other Game')
        page.select_option('#bp-sport','nba')
        expect(rows).to_have_count(4)
        page.locator('#bp-filter').click()
        page.select_option('#bp-market','main')
        expect(rows).to_have_count(0)
        page.locator('#bp-reset').click()
        expect(rows).to_have_count(5)
        page.locator('#bp-saved').click()
        expect(rows).to_have_count(1)
        rows.first.locator('.bp-star').click()
        expect(rows).to_have_count(0)

    def test_book_comparisons(self):
        # Each row is its own snapshot. References can be outside My books
        # and must not replace the highest-ranked qualifying price.
        picks = self.data['picks']
        picks[2]['reference_odds'] = {'pn':[140,-165], 'circa':[125,-140], 'kal':[130,-160],
                                      'dk':[180,-200], 'cz':[None,-115], 'mgm':[115,-130]}
        picks[3]['reference_odds'] = {'pn':[250,-325]}
        picks[4]['reference_odds'] = {'pn':[108,-127], 'circa':['<img src=x>',-133]}
        picks[5]['reference_odds'] = {'pn':[-120,103]}
        self.signed_in()
        page = self.page
        rows = page.locator('.bp-row')
        over = rows.filter(has_text='Demo Guard').filter(has_text='Over 5.5 assists')
        expect(over.locator('.bp-quote')).to_contain_text('FanDuel')
        expect(over.locator('.bp-side-label')).to_have_text('O/U')
        expect(over.locator('.bp-pair').first).to_have_text('+130/-160')
        expect(over.locator('.bp-pair:has(img[alt="Pinnacle"])')).to_have_text('+140/-165')
        expect(over.locator('.bp-pair:has(img[alt="Caesars"])')).to_have_text('—/-115')
        expect(rows.filter(has_text='Over 6.5 assists').locator('.bp-pair')).to_have_text('+250/-325')
        strip = over.locator('.bp-strip')
        self.assertGreater(strip.evaluate('el => (el.scrollLeft = el.scrollWidth, el.scrollLeft)'), 0)
        over.locator('.bp-star').click()
        expect(over.locator('.bp-star')).to_have_attribute('aria-pressed', 'true')
        self.assertGreater(strip.evaluate('el => el.scrollLeft'), 0)
        under = rows.filter(has_text='Under 5.5 assists')
        expect(under.locator('.bp-pair').first).to_have_text('+108/-127')
        expect(under.locator('.bp-pair').first.locator('.bp-side')).to_have_text('-127')
        under.locator('.bp-open').click()
        table = page.locator('.bp-book-table')
        expect(table.locator('thead th')).to_have_text(['Book','Over','Under'])
        expect(table.locator('tbody tr').last.locator('td')).to_have_text(['—','-133'])
        expect(page.locator('img[src="x"]')).to_have_count(0)
        page.keyboard.press('Escape')
        page.evaluate("CURR_USER.metadata.odds_format = 'decimal'")
        page.locator('#bp-refresh').click()
        expect(under.locator('.bp-pair').first).to_have_text('2.08/1.79')
        rows.first.locator('.bp-open').click()
        expect(table.locator('thead th')).to_have_text(['Book','Away','Home'])
        expect(table.locator('.bp-side')).to_have_text('2.03')

    def test_refresh_and_access(self):
        self.signed_in()
        page = self.page
        rows = page.locator('.bp-row')
        rows.first.locator('.bp-open').click()
        self.code = 503
        page.locator('#bp-refresh').evaluate('button => button.click()')
        expect(page.locator('#bp-status')).to_contain_text('unexpired')
        expect(rows).to_have_count(5)
        self.code = 200
        self.data['generated_at'] = (datetime.now(timezone.utc)-timedelta(minutes=20)).isoformat()
        page.locator('#bp-refresh').evaluate('button => button.click()')
        expect(page.locator('#bp-sheet')).to_be_hidden()
        expect(rows).to_have_count(0)
        for code, message in [(401,'Sign in'),(403,'Sharp')]:
            self.code = code
            page.locator('#bp-refresh').click()
            expect(page.locator('#bp-status')).to_contain_text(message)
            expect(page.locator('#bp-controls')).to_be_hidden()
        self.data = report()
        self.code = 200
        page.locator('#bp-refresh').click()
        expect(rows).to_have_count(5)
        page.locator('.bp-star').first.click()
        page.wait_for_function("CURR_USER.metadata.watchlist?.length === 1")
        team = page.evaluate('CURR_USER.metadata.watchlist[0]')
        self.assertEqual((team['page'],team['player'],team['quote']['under']),('main','van',True))

    def test_dashboard_top_three(self):
        self.signed_in('dashboard')
        page = self.page
        expect(page.locator('.bp-row')).to_have_count(3)
        expect(page.locator('.bp-row').nth(1)).to_contain_text('FanDuel')
        page.locator('.bp-star').nth(1).click()
        expect(page.locator('#dash-plays')).to_contain_text('Demo Guard')
        expect(page.locator('#bp-all')).to_have_attribute('href','./best-plays.html')

    def test_local_preview_and_navigation(self):
        page = self.page
        page.goto(self.origin + '/dashboard.html')
        page.locator('#bp-all').click()
        expect(page.locator('#bp-note')).to_contain_text('Sample data')
        self.assertTrue(page.evaluate("!CURR_USER && !CURR_SESSION"))
        self.assertGreaterEqual(page.locator('.bp-row').evaluate_all("""nodes => nodes.filter(el =>
            el.getBoundingClientRect().bottom <= document.querySelector('#bp-nav').getBoundingClientRect().top).length"""),5)
        for width in [320,390,760,768,1280]:
            page.set_viewport_size({'width':width,'height':844})
            self.assertTrue(page.evaluate('document.documentElement.scrollWidth <= innerWidth'),width)
        page.set_viewport_size({'width':390,'height':844})
        page.locator('.bp-row').first.locator('.bp-open').click()
        star = page.locator('#bp-sheet .bp-star')
        expect(star).to_have_attribute('aria-pressed','true')
        star.click()
        expect(star).to_have_attribute('aria-pressed','false')
        page.keyboard.press('Escape')
        page.locator('#bp-saved').click()
        expect(page.locator('.bp-row')).to_have_count(2)
        page.locator('#bp-home').click()
        expect(page.locator('#dash-plays a')).to_have_count(2)
        page.locator('#bp-pages').click()
        expect(page.locator('#page-picker-panel')).to_be_visible()


if __name__ == '__main__':
    unittest.main(verbosity=2)
