"""Offline profile persistence and Kelly display checks on real tables and cards."""
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
import runpy
from threading import Thread
import unittest

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
PROFILE = runpy.run_path(str(ROOT / 'tests/profile-table-scale.py'))
NCAAB = runpy.run_path(str(ROOT / 'tests/ncaab-page.py'))


class KellyDisplayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), partial(PROFILE['Quiet'], directory=str(ROOT)))
        cls.thread = Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.origin = f'http://localhost:{cls.server.server_port}'
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(headless=True)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def setUp(self):
        self.page = self.browser.new_page(viewport={'width': 1280, 'height': 900})
        self.errors = []
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))

    def tearDown(self):
        self.page.close()
        self.assertEqual(self.errors, [])

    def profile(self, metadata):
        PROFILE['mock_page'](self.page, metadata)
        self.page.goto(self.origin + '/profile.html')
        self.page.wait_for_function("document.body.dataset.profileState === 'ready'")

    def table(self):
        NCAAB['HARNESS']['mock_page'](self.page)
        payload = NCAAB['payload']()
        for row in payload['data']:
            row['bookOdds'] = {**row['bookOdds'], 'px': '300/-400'}
        self.page.route('**/api/ncaab*', lambda route: route.fulfill(json=payload))
        self.page.goto(self.origin + '/ncaab.html?view=table&devig=pn&weight=1')
        self.page.wait_for_function("document.getElementById('data-status')?.hidden === true && TABLE.getData('active').length > 0")
        self.page.locator('.table-refresh-auto input').uncheck()

    def assert_table_display(self, dollars):
        row = self.page.evaluate("TABLE.getRows('active')[0].getData()")
        self.assertGreater(row['kelly'], 0)
        unit_size = self.page.evaluate('getUnitSize()')
        expected = f"${row['kelly'] * unit_size:.2f}" if dollars else f"{row['kelly']:.2f}u"
        expect(self.page.locator('.tabulator-row [tabulator-field="kelly"]').first).to_have_text(expected)
        expect(self.page.locator('#kelly-toggle-btn')).to_have_text('$' if dollars else 'u')
        return expected

    def test_profile_default_reset_save_failure_and_mobile_layout(self):
        self.profile({'unit_size': 25, 'kelly_fraction': 0.125, 'keep': {'value': True}})
        select = self.page.locator('#profile-kelly-display')
        save, reset = self.page.locator('#profile-save'), self.page.locator('#profile-reset')
        expect(select).to_have_value('units')
        expect(save).to_be_disabled()
        select.select_option('dollars')
        expect(save).to_be_enabled()
        reset.click()
        expect(select).to_have_value('units')
        self.assertEqual(self.page.evaluate('profileWrites.length'), 0)
        select.select_option('dollars')
        save.click()
        expect(self.page.locator('#profile-save-status')).to_have_attribute('data-tone', 'success')
        metadata = self.page.evaluate('profileWrites[0].value.metadata')
        self.assertEqual(metadata['kelly_display'], 'dollars')
        self.assertEqual(metadata['unit_size'], 25)
        self.assertEqual(metadata['kelly_fraction'], 0.125)
        self.assertEqual(metadata['keep'], {'value': True})
        self.assertEqual(self.page.evaluate("JSON.parse(localStorage.cached_profile).metadata.kelly_display"), 'dollars')
        select.select_option('units')
        self.page.evaluate('profileSaveError = true')
        save.click()
        expect(self.page.locator('#profile-save-status')).to_have_attribute('data-tone', 'error')
        self.assertEqual(self.page.evaluate('CURR_USER.metadata.kelly_display'), 'dollars')
        self.assertEqual(self.page.evaluate("JSON.parse(localStorage.cached_profile).metadata.kelly_display"), 'dollars')
        reset.click()
        expect(select).to_have_value('dollars')
        self.page.set_viewport_size({'width': 320, 'height': 700})
        select.scroll_into_view_if_needed()
        box = select.bounding_box()
        self.assertGreaterEqual(box['x'], 0)
        self.assertLessEqual(box['x'] + box['width'], 320)
        self.assertTrue(self.page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'))

    def test_saved_display_applies_to_table_modal_cards_and_new_visits(self):
        self.profile({'unit_size': 25})
        self.page.locator('#profile-kelly-display').select_option('dollars')
        self.page.locator('#profile-save').click()
        expect(self.page.locator('#profile-save-status')).to_have_attribute('data-tone', 'success')
        self.table()
        expected = self.assert_table_display(True)
        self.page.evaluate("showCardModal(TABLE.getRows('active')[0].getData())")
        metric = self.page.locator('#card-modal-inner .metric-pill').filter(has=self.page.locator('.kelly-fraction-button'))
        expect(metric.locator('div').first).to_have_text(expected)
        self.page.locator('#card-modal-close').click()
        self.page.locator('#kelly-toggle-btn').click()
        unit_expected = self.assert_table_display(False)
        self.assertEqual(self.page.evaluate('CURR_USER.metadata.kelly_display'), 'dollars')
        self.table()
        self.assert_table_display(True)
        self.page.set_viewport_size({'width': 390, 'height': 844})
        self.page.locator('#header-view-select').select_option('mobile')
        metrics = self.page.locator('#card-container .metric-pill').filter(has=self.page.locator('.kelly-fraction-button'))
        expect(metrics.first.locator('div').first).to_have_text(expected)
        self.page.evaluate('toggleKellyDollars()')
        expect(metrics.first.locator('div').first).to_have_text(unit_expected)
        self.page.set_viewport_size({'width': 1280, 'height': 900})
        self.profile(self.page.evaluate('CURR_USER.metadata'))
        expect(self.page.locator('#profile-kelly-display')).to_have_value('dollars')
        self.page.locator('#profile-kelly-display').select_option('units')
        self.page.locator('#profile-save').click()
        expect(self.page.locator('#profile-save-status')).to_have_attribute('data-tone', 'success')
        self.table()
        self.assert_table_display(False)

    def test_guest_default_and_delayed_profile_preserve_page_toggle(self):
        self.table()
        self.assert_table_display(False)
        self.page.evaluate("() => { CURR_USER = {id: 'late-profile', metadata: {kelly_display: 'dollars', unit_size: 50}}; hydrateAfterProfileLoad(); }")
        self.assert_table_display(True)
        self.page.locator('#kelly-toggle-btn').click()
        self.page.evaluate('hydrateAfterProfileLoad()')
        self.assert_table_display(False)
        self.page.evaluate('localStorage.removeItem("cached_profile")')
        self.table()
        self.assert_table_display(False)
        self.profile({'kelly_display': 'invalid'})
        expect(self.page.locator('#profile-kelly-display')).to_have_value('units')


if __name__ == '__main__':
    unittest.main()
