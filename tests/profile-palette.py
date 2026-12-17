"""Offline palette persistence, account isolation and real table/mobile checks."""
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
import json
import runpy
import tempfile
from threading import Thread
import unittest

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PROFILE = runpy.run_path(str(ROOT / 'tests/profile-table-scale.py'))
NCAAB = runpy.run_path(str(ROOT / 'tests/ncaab-page.py'))
PALETTES = {
    'black-gold': ('#0d0e0e', '#1d201d', '#151815', '#ddbd69'),
    'graphite-ice': ('#151719', '#202428', '#1b1e21', '#9fcee2'),
    'slate-sky': ('#131b24', '#1f2d3d', '#192432', '#90c1e5'),
    'obsidian-silver': ('#0e1012', '#1a1d21', '#14171a', '#c4cad4'),
    'carbon-amber': ('#121110', '#24201a', '#1b1814', '#efb45b'),
    'basalt-sage': ('#151918', '#252c28', '#1c221f', '#a6bea0'),
    'merlot': ('#190f14', '#2d1c25', '#23151d', '#d998ac'),
    'espresso': ('#18120f', '#2c211b', '#221914', '#cea77f'),
    'forest-ivory': ('#0f1713', '#1b2b23', '#15211b', '#e1d6b8'),
}


def rgb(value):
    return 'rgb(%s)' % ', '.join(str(int(value[i:i+2], 16)) for i in (1, 3, 5))


class PaletteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), partial(PROFILE['Quiet'], directory=str(ROOT)))
        cls.thread = Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.origin = f'http://localhost:{cls.server.server_port}'
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(headless=True, args=[
            '--disable-logging', f'--log-file={Path(tempfile.gettempdir()) / "palette-browser.log"}'])

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def setUp(self):
        self.context = self.browser.new_context(viewport={'width': 1440, 'height': 900})
        self.page = self.context.new_page()
        self.errors = []
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))

    def tearDown(self):
        self.context.close()
        self.assertEqual(self.errors, [])

    def style(self, selector, prop='backgroundColor'):
        return self.page.locator(selector).first.evaluate('(el, prop) => getComputedStyle(el)[prop]', prop)

    def palette(self):
        return self.page.locator('html').get_attribute('data-palette')

    def profile(self, metadata=None):
        PROFILE['mock_page'](self.page, metadata or {})
        self.page.goto(self.origin + '/profile.html')
        self.page.wait_for_function("document.body.dataset.profileState === 'ready'")

    def table(self, view='table'):
        NCAAB['HARNESS']['mock_page'](self.page)
        self.page.route('**/api/ncaab*', lambda route: route.fulfill(json=NCAAB['payload']()))
        self.page.goto(self.origin + f'/ncaab.html?view={view}&devig=pn&weight=1')
        self.page.wait_for_function("document.getElementById('data-status')?.hidden === true && (CURRENT_VIEW === 'mobile' ? document.querySelector('#card-container .data-card') : TABLE.getData('active').length > 0)")
        self.page.mouse.move(0, 0)

    def test_profile_preview_reset_save_failure_and_validation(self):
        self.profile({'palette': 'graphite-ice', 'custom_fixture': {'keep': True}})
        select = self.page.locator('#profile-palette')
        save, reset = self.page.locator('#profile-save'), self.page.locator('#profile-reset')
        self.assertEqual(select.input_value(), 'graphite-ice')
        self.assertEqual(select.locator('option').all_text_contents(),
                         ['Default (current)', 'Black & Gold', 'Graphite & Ice', 'Slate & Sky',
                          'Obsidian & Silver', 'Carbon & Amber', 'Basalt & Sage',
                          'Merlot', 'Espresso', 'Forest & Ivory'])
        self.assertTrue(save.is_disabled())
        for name, colors in PALETTES.items():
            select.select_option(name)
            self.assertEqual(self.palette(), name)
            self.assertEqual(self.style('body'), rgb(colors[0]))
            self.assertEqual(self.style('.profile-panel'), rgb(colors[1]))
            self.assertEqual(self.style('#profile-save'), rgb(colors[3]))
        self.assertEqual(self.page.evaluate('profileWrites.length'), 0)
        self.assertIsNone(self.page.evaluate("localStorage.getItem('cached_profile')"))
        reset.click()
        self.assertEqual(self.palette(), 'graphite-ice')
        self.assertTrue(save.is_disabled())
        select.select_option('black-gold')
        save.click()
        self.page.wait_for_function("document.getElementById('profile-save-status').dataset.tone === 'success'")
        metadata = self.page.evaluate('profileWrites[0].value.metadata')
        self.assertEqual(metadata['palette'], 'black-gold')
        self.assertEqual(metadata['custom_fixture'], {'keep': True})
        self.assertEqual(self.page.evaluate("JSON.parse(localStorage.cached_profile).metadata.palette"), 'black-gold')
        self.page.evaluate('window.profileSaveError = true')
        select.select_option('slate-sky')
        save.click()
        self.page.wait_for_function("document.getElementById('profile-save-status').dataset.tone === 'error'")
        self.assertEqual(self.palette(), 'slate-sky')
        self.assertEqual(self.page.evaluate("JSON.parse(localStorage.cached_profile).metadata.palette"), 'black-gold')
        reset.click()
        self.assertEqual(self.palette(), 'black-gold')
        select.evaluate("el => {el.add(new Option('Invalid', 'invalid')); el.value='invalid'; el.dispatchEvent(new Event('change', {bubbles:true}));}")
        count = self.page.evaluate('profileWrites.length')
        save.click()
        self.assertEqual(self.page.locator('#profile-save-status').inner_text(), 'Choose a valid site palette.')
        self.assertEqual(self.page.evaluate('profileWrites.length'), count)
        reset.click()
        self.page.evaluate('window.profileSaveError = false')
        select.select_option('default')
        save.click()
        self.page.wait_for_function("document.getElementById('profile-save-status').dataset.tone === 'success'")
        self.assertEqual(self.page.evaluate("JSON.parse(localStorage.cached_profile).metadata.palette"), 'default')
        self.table()
        self.assertEqual(self.palette(), 'default')

    def test_player_comparison_follows_palette_on_table_and_cards(self):
        for view, width in [('table', 1440), ('mobile', 390)]:
            self.page.set_viewport_size({'width': width, 'height': 844})
            self.table(view)
            root = '#table' if view == 'table' else '#card-container'
            self.page.locator(root + ' .player-lines-trigger').filter(has_text='Test Guard').first.click()
            dialog = '#player-lines-dialog '
            self.page.locator(dialog + 'tr.is-selected').wait_for()
            self.page.mouse.move(0, 0)
            selectors = ['thead th', 'tbody tr:not(.is-selected) td', 'tr.is-selected td', 'tr.is-selected th']
            def surfaces():
                return [self.style(dialog + selector) for selector in selectors]
            baseline = surfaces()
            best = self.style(dialog + '.is-best > span', 'color')
            for name, (bg, panel, row, accent) in PALETTES.items():
                self.page.evaluate('(name) => EVPalette.preview(name)', name)
                head, price, selected, line = surfaces()
                self.assertEqual((head, price), (rgb(panel), rgb(bg)))
                self.assertEqual(line, selected)
                self.assertNotEqual(price, selected)
                self.assertEqual(self.style(dialog + 'tr.is-selected th', 'color'), rgb(accent))
                self.assertEqual(self.style(dialog + '[aria-selected="true"]', 'color'), rgb(accent))
                self.assertEqual(self.style(dialog + '.is-best > span', 'color'), best)
            self.page.evaluate("EVPalette.preview('default')")
            self.assertEqual(surfaces(), baseline)

    def test_table_mobile_default_restore_and_semantic_colors(self):
        self.table()
        selectors = ['body', '#header', 'footer', '.tabulator-header', '.tabulator-row', '.tabulator-row-even', '#header-view-select']
        baseline = [self.style(selector) for selector in selectors]
        semantic_selector = '.game-log-bar.hit'
        semantic = self.style(semantic_selector, 'fill')
        for name, colors in PALETTES.items():
            self.page.evaluate('(name) => EVPalette.preview(name)', name)
            self.assertEqual(self.style('body'), rgb(colors[0]))
            self.assertEqual(self.style('#header'), rgb(colors[1]))
            self.assertEqual(self.style('.tabulator-header'), rgb(colors[1]))
            self.assertEqual(self.style('.tabulator-row-even'), rgb(colors[2]))
            self.assertEqual(self.style(semantic_selector, 'fill'), semantic)
            self.assertNotEqual(self.style('#devig-button'), 'rgb(32, 56, 77)')
            self.page.screenshot(path=str(Path(tempfile.gettempdir()) / f'palette-{name}-table.png'))
        self.page.evaluate("EVPalette.preview('default')")
        self.assertEqual([self.style(selector) for selector in selectors], baseline)
        # Default must also match a page with the new stylesheet entirely removed.
        self.page.locator('link[href^="palette.css"]').evaluate('el => el.disabled = true')
        self.assertEqual([self.style(selector) for selector in selectors], baseline)
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.table('mobile')
        self.page.locator('.data-card .card-header').filter(has_text='Test Guard').first.click(position={'x': 4, 'y': 4})
        semantic = self.style('.game-log-bar.hit', 'fill')
        self.page.evaluate("EVPalette.preview('black-gold')")
        self.assertEqual(self.style('.data-card'), rgb(PALETTES['black-gold'][2]))
        self.assertEqual(self.style('.game-log-bar.hit', 'fill'), semantic)
        self.assertTrue(self.page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'))
        self.page.screenshot(path=str(Path(tempfile.gettempdir()) / 'palette-black-gold-mobile.png'))

    def test_saved_palette_across_pages_tabs_and_account_changes(self):
        self.profile({'palette': 'default'})
        self.page.locator('#profile-palette').select_option('merlot')
        self.page.locator('#profile-save').click()
        self.page.wait_for_function("document.getElementById('profile-save-status').dataset.tone === 'success'")
        self.table()
        self.assertEqual(self.palette(), 'merlot')
        other = self.context.new_page()
        other.route('https://**/*', lambda route: route.fulfill(body=''))
        other.goto(self.origin + '/faq.html')
        self.assertEqual(other.locator('html').get_attribute('data-palette'), 'merlot')
        other.evaluate("localStorage.setItem('cached_profile', JSON.stringify({id:'profile-fixture', metadata:{palette:'black-gold'}}))")
        self.page.wait_for_function("document.documentElement.dataset.palette === 'black-gold'")
        self.page.evaluate("EVPalette.preview('graphite-ice'); cacheProfile({id:'profile-fixture', metadata:{palette:'merlot'}})")
        self.assertEqual(self.palette(), 'graphite-ice')  # refresh must not overwrite a draft
        self.page.evaluate("cacheProfile({id:'another-user', metadata:{palette:'merlot'}})")
        self.assertEqual(self.palette(), 'merlot')
        self.page.evaluate('syncPageSession(null)')
        self.assertEqual(self.palette(), 'default')
        other.wait_for_function("document.documentElement.dataset.palette === 'default'")

    def test_small_profile_and_invalid_saved_preference(self):
        self.page.set_viewport_size({'width': 320, 'height': 844})
        self.profile({'palette': 'retired-palette'})
        self.assertEqual(self.palette(), 'default')
        self.assertEqual(self.page.locator('#profile-palette').input_value(), 'default')
        self.page.locator('#profile-palette').select_option('black-gold')
        self.page.locator('#profile-palette').scroll_into_view_if_needed()
        self.assertTrue(self.page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'))
        bounds = self.page.locator('#profile-palette').bounding_box()
        self.assertLessEqual(bounds['x'] + bounds['width'], 320)
        self.page.screenshot(path=str(Path(tempfile.gettempdir()) / 'palette-profile-320.png'))
        self.page.set_viewport_size({'width': 1440, 'height': 1100})
        self.page.evaluate('scrollTo(0,0)')
        self.page.screenshot(path=str(Path(tempfile.gettempdir()) / 'palette-profile-desktop.png'))

    def test_bad_cache_does_not_break_page_boot(self):
        self.page.add_init_script("localStorage.setItem('cached_profile', '{broken')")
        self.table()
        self.assertEqual(self.palette(), 'default')
        self.page.add_init_script("Storage.prototype.getItem = function() {throw new Error('Storage disabled')}")
        self.page.goto(self.origin + '/faq.html')
        self.assertEqual(self.palette(), 'default')


if __name__ == '__main__':
    unittest.main(verbosity=2)
