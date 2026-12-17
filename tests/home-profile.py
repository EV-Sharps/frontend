"""Offline mobile shortcut, account selection and Discord opt-in checks."""
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import runpy
import unittest

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
Quiet = runpy.run_path(str(ROOT / 'tests/profile-table-scale.py'))['Quiet']

SESSION = """window.supabase = {createClient(_url, _key, options) {
    window.authOptions = options.auth;
    const user = {id:'me', email:'test@example.test', identities:[]};
    if (location.hash.includes('access_token=mock')) {
        localStorage.session = 'active';
        history.replaceState(null, '', location.pathname);
    }
    function session() { return {data:{session: localStorage.session ? {
        user, access_token:'mock', expires_at: Date.now()/1000 + (localStorage.session === 'old' ? -5 : 3600)
    } : null}}; }
    return {
        auth:{
            async getSession() { if (localStorage.offline) throw Error('offline'); return session(); },
            async refreshSession() {localStorage.session = 'active'; return session();},
            async signInWithOAuth({options}) {location.assign(options.redirectTo + '#access_token=mock'); return {};},
            onAuthStateChange(callback) {window.authCallback = callback;}
        },
        from() {return {
            select(fields) {return {eq(_, id) {return {async maybeSingle() {
                const metadata = JSON.parse(localStorage.preferences || '{}');
                const result = {id, tier:localStorage.tier || 'sharp', discord_id:'987654321012345678', metadata};
                return {data:result};
            }};}};},
            update({metadata}) {return {async eq() {localStorage.preferences = JSON.stringify(metadata); return {};}};}
        };}
    };
}};"""


class HomeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=str(ROOT)))
        cls.thread = Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.origin = f'http://localhost:{cls.server.server_port}'
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch()

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def setUp(self):
        self.context = self.browser.new_context(viewport={'width': 360, 'height': 800}, is_mobile=True, has_touch=True)
        self.errors, self.requests = [], []
        self.context.add_init_script(SESSION)
        self.context.route('https://**/*', lambda r: r.fulfill(body='', content_type='application/javascript'))
        self.context.route('**/api/**', lambda r: r.fulfill(json={}))
        self.context.route('**/api/discord/bet-roles', self.roles)
        self.context.route('**/movement.html?**', lambda r: r.fulfill(body='Movement', content_type='text/html'))
        self.fail = False
        self.page = self.open_page()
        self.page.goto(self.origin + '/')

    def open_page(self):
        page = self.context.new_page()
        page.on('pageerror', lambda exc: self.errors.append(str(exc)))
        page.set_default_timeout(4500)
        return page

    def roles(self, route):
        req = route.request
        if req.method == 'OPTIONS':
            return route.fulfill(headers={'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,PUT',
                                          'access-control-allow-headers':'authorization,content-type'})
        self.assertEqual(req.headers['authorization'], 'Bearer mock')
        self.requests.append((req.method, req.post_data_json))
        headers = {'access-control-allow-origin': '*'}
        if self.fail:
            return route.fulfill(status=429, headers=headers, json={'error':'rate_limited'})
        if req.method == 'PUT':
            return route.fulfill(headers=headers, json=req.post_data_json)
        route.fulfill(headers=headers, json={'roles':{'mlb':True,'nhl':False,'nfl':False,'nba':True,'college':False}})

    def tearDown(self):
        self.context.close()
        self.assertEqual(self.errors, [])

    def test_home_page_picker_header_and_sport_navigation(self):
        p = self.page
        for width in (320, 390, 601, 900, 1280):
            p.set_viewport_size({'width': width, 'height': 800})
            button = p.locator('#page-picker-btn')
            button.click()
            panel = p.locator('#page-picker-panel').bounding_box()
            self.assertGreaterEqual(panel['x'], 0)
            self.assertLessEqual(panel['x'] + panel['width'], width + 1)
            self.assertTrue(p.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'))
            self.assertTrue(p.evaluate('''() => {
                const rects = ['.header-inner .brand','#page-picker-btn','.sign-in']
                    .map(s => document.querySelector(s).getBoundingClientRect());
                return rects.every(r => r.top < rects[0].bottom && r.bottom > rects[0].top);
            }'''))
            p.click('.pp-close')
        p.click('#page-picker-btn')
        p.fill('#page-picker-search', 'nhl movement')
        p.click('.pp-page-link[data-page="movement?sport=nhl"]')
        p.wait_for_url(self.origin + '/movement.html?sport=nhl')

    def test_home_picker_saves_favorites_without_replacing_preferences(self):
        p = self.page
        p.evaluate("localStorage.session='active'; localStorage.preferences=JSON.stringify({keep:1,page_favorites:['atgs']})")
        p.reload()
        p.wait_for_function('CURR_USER?.metadata?.keep === 1')
        p.click('#page-picker-btn')
        p.click('.pp-tab[data-key=nhl]')
        p.click('.pp-star[data-val=fgs]')
        self.assertEqual(p.evaluate('JSON.parse(localStorage.preferences)'),
                         {'keep':1,'page_favorites':['atgs','fgs']})

    def test_profile_saves_then_new_shortcut_renews_session_and_opens_choice(self):
        p = self.page
        self.assertTrue(p.evaluate('authOptions.persistSession && authOptions.autoRefreshToken'))
        p.evaluate("localStorage.session='active'; localStorage.preferences=JSON.stringify({keep:1})")
        p.goto(self.origin + '/profile.html')
        select = p.locator('#profile-start-page')
        select.select_option('atgs')
        p.locator('#profile-reset').click()
        self.assertEqual(select.input_value(), '')
        select.select_option('movement?sport=nhl')
        p.locator('#profile-save').click()
        p.wait_for_function("JSON.parse(localStorage.preferences).start_page === 'movement?sport=nhl'")
        self.assertEqual(p.evaluate('JSON.parse(localStorage.preferences).keep'), 1)
        p.evaluate("localStorage.session='old'")
        p.close()
        new = self.open_page()
        new.goto(self.origin + '/')
        new.wait_for_url(self.origin + '/movement.html?sport=nhl')
        self.assertEqual(new.evaluate('localStorage.session'), 'active')
        new.goto(self.origin + '/profile.html')
        new.select_option('#profile-start-page', '')
        new.click('#profile-save')
        new.wait_for_function("!('start_page' in JSON.parse(localStorage.preferences))")
        new.goto(self.origin + '/')
        new.wait_for_function("document.querySelector('#home-account').textContent === 'My profile'")

    def test_guest_cached_account_and_ineligible_or_external_page_stay_home(self):
        p = self.page
        p.evaluate("localStorage.cached_profile=JSON.stringify({id:'someone',tier:'sharp',metadata:{start_page:'atgs'}})")
        p.reload()
        self.assertEqual(p.inner_text('#home-account'),'Sign in')
        p.evaluate("localStorage.session='active'; localStorage.tier='free'")
        for choice in ['movement?sport=nhl', 'https://invalid.example', '//invalid.example', 'index', '']:
            p.evaluate('value => localStorage.preferences=JSON.stringify({start_page:value})',choice)
            p.reload()
            p.wait_for_function("document.querySelector('#home-account').textContent === 'My profile'")
            self.assertEqual(p.url,self.origin+'/')
        p.goto(self.origin+'/profile.html')
        p.wait_for_selector('#profile-start-page')
        self.assertEqual(p.locator('#profile-start-page option[value="atgs"]').count(), 0)
        self.assertTrue(p.locator('#discord-bets').is_hidden())
        self.assertEqual(self.requests, [])

    def test_sign_in_from_home_uses_choice_and_links_preserve_referral_and_anchor(self):
        p = self.page
        p.evaluate("localStorage.preferences = JSON.stringify({start_page:'movement?sport=nhl'})")
        p.click('.sign-in')
        p.locator('#profile-guest .discord').click()
        p.wait_for_url(self.origin + '/movement.html?sport=nhl')
        p.goto(self.origin+'/?ref=MYCODE')
        self.assertIn('ref=MYCODE',p.get_attribute('.sign-in','href'))
        p.goto(self.origin+'/#free-pages')
        self.assertTrue(p.url.endswith('/#free-pages'))

    def test_discord_current_choices_toggle_only_one_sport_and_rollback_on_error(self):
        p = self.page
        p.evaluate("localStorage.session='active'")
        p.goto(self.origin+'/profile.html')
        nhl = p.locator('#discord-bets input[value=nhl]')
        mlb = p.locator('#discord-bets input[value=mlb]')
        self.assertTrue(mlb.is_checked())
        self.assertFalse(nhl.is_checked())
        self.assertTrue(p.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'))
        nhl.check()
        p.wait_for_function("document.querySelector('#discord-bet-status').textContent.includes('NHL notifications on')")
        self.assertTrue(mlb.is_checked())
        self.assertEqual(self.requests[-1],('PUT',{'sport':'nhl','enabled':True}))
        self.fail=True
        mlb.click()
        p.wait_for_selector('#discord-bet-retry')
        self.assertTrue(mlb.is_checked())
        self.assertEqual(self.requests[-1],('PUT',{'sport':'mlb','enabled':False}))
        self.fail=False
        p.click('#discord-bet-retry')
        p.wait_for_selector('#discord-bets input:enabled')

    def test_transient_auth_failure_shows_retry_instead_of_guest(self):
        p = self.page
        p.evaluate("localStorage.session='active'; localStorage.offline='yes'")
        p.goto(self.origin + '/profile.html')
        p.wait_for_selector('#profile-load-error')
        self.assertFalse(p.locator('#profile-guest').is_visible())
        p.evaluate("delete localStorage.offline")
        p.click('#profile-retry')
        p.wait_for_selector('#profile-dashboard')

    def test_returning_to_the_shortcut_picks_up_another_tabs_login_and_logout(self):
        p = self.page
        p.evaluate("localStorage.session='active'; window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))")
        p.wait_for_function("document.querySelector('#home-account').textContent === 'My profile'")
        p.click('.sign-in')
        p.wait_for_selector('#discord-bet-options input')
        p.evaluate("delete localStorage.session; authCallback('SIGNED_OUT', null)")
        p.wait_for_selector('#profile-guest')
        self.assertFalse(p.locator('#discord-bets').is_visible())
        p.evaluate("""async () => {
            localStorage.session='active';
            authCallback('SIGNED_IN',(await SB.auth.getSession()).data.session);
        }""")
        p.wait_for_selector('#profile-dashboard')


if __name__ == '__main__':
    unittest.main()
