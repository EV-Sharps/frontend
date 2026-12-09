"""Offline Cheat Sheets loading checks: python -B tests/cheat-loading.py.

Uses Chromium touch/mobile emulation and desktop, not a physical iOS device.
Optional EV_CHEAT_SITE points to the site when testing staged files.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from urllib.parse import urlsplit
import json
import os

from playwright.sync_api import expect, sync_playwright

STAGED = Path(__file__).resolve().parents[1]
SITE = Path(os.environ.get('EV_CHEAT_SITE', STAGED))
state = {'requests': [], 'held': {}, 'failures': {}}


def fixture(name):
    sport = name.removeprefix('record_').removesuffix('.js')
    prop = 'sog' if sport.startswith('nhl') else 'pts'
    base = 50 if sport.endswith('_long') else 30 if sport == 'nhl' else 10
    records = {method: {book: {f'{prop}-vs-ref{i}': {
        window: dict(wins=80, losses=40, roi=base + offset + i, profit=base+i, kelly=base+i/2)
        for window in ['All', 'SZN', 'L7']}
        for i in range(10)} for book in ['best', 'fd']}
        for method, offset in [('probit', 0), ('worst', 1), ('mult', 2)]}
    return 'var RECORD_UPD="2026-12-08T12:00:00Z"; var RECORD=' + json.dumps(records) + ';'


class Handler(SimpleHTTPRequestHandler):
    def translate_path(self, path):
        name = urlsplit(path).path.lstrip('/')
        if name in ['cheat.html', 'cheat-record-worker.js']:
            return str(STAGED/name)
        return super().translate_path(path)

    def do_GET(self):
        name = urlsplit(self.path).path.lstrip('/')
        if name.startswith('record') or name == 'cheat-record-worker.js':
            state['requests'].append(name)
            held = state['held'].get(name)
            failure = state['failures'].get(name)
            if held:
                held[0].set()
                held[1].wait(10)
            if failure:
                self.send_error(failure)
                return
            if name.startswith('record'):
                assert name not in ['record.js', 'record_long.js'], 'All-sport downloads must not return'
                body = fixture(name).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/javascript')
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                self.wfile.write(body)
                return
        return super().do_GET()

    def log_message(self, *_args): pass

    def handle(self):
        try:
            super().handle()
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass


def hold(name):
    events = (Event(), Event())
    state['held'][name] = events
    return events


def setup_page(browser, width):
    page = browser.new_page(viewport={'width': width, 'height': 844},
                            is_mobile=width < 600, has_touch=width < 600)
    page.set_default_timeout(7000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.route('https://**/*', lambda route: route.fulfill(body='', content_type='application/javascript'))
    page.route('**/auth.js', lambda route: route.fulfill(
        body=(SITE/'auth.js').read_text(encoding='utf-8').replace('let ENABLE_AUTH = true;', 'let ENABLE_AUTH = false;'),
        content_type='application/javascript'))
    return page, errors


def ready(page):
    page.wait_for_function("recordLoadState === 'ready'")
    assert page.evaluate('recordWorker === null && recordTimer === null'), 'Worker and timer must be released'


def check(browser, origin, width):
    state['requests'], state['held'], state['failures'] = [], {}, {}
    started, release = hold('record_nba.js')
    page, errors = setup_page(browser, width)
    page.goto(f'{origin}/cheat.html?sport=nba')
    assert started.wait(2)
    expect(page.locator('#cheat-record-status')).to_contain_text('Loading')
    expect(page.locator('#page-picker-btn')).to_be_visible()
    assert page.locator('.book-card').count() == 0
    page.select_option('#method-select', 'mult')
    expect(page.locator('#cheat-record-status')).to_contain_text('Loading')
    release.set()
    ready(page)
    assert state['requests'].count('record_nba.js') == 1
    assert page.locator('.entry').count() == 12, 'Only the six visible rows per card are needed initially'
    expect(page.locator('.units-badge').first).to_have_text('+21%')
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')

    card = page.locator('.book-card').first
    card.locator('.expand-btn').click()
    assert card.locator('.entry').count() == 10, 'Expansion must expose every result'
    page.evaluate("window.open = (...args) => { window.lastHeatmap = args; };")
    card.locator('.map-link').last.click()
    assert page.evaluate("lastHeatmap[0].includes('sport=nba') && lastHeatmap[0].includes('devig=ref0') && lastHeatmap[0].includes('method=mult') && lastHeatmap[0].includes('book=best')")
    card.locator('.expand-btn').click()
    page.evaluate('toggleAll(true)')
    assert page.locator('.entry').count() == 20
    page.evaluate('toggleView()')
    expect(page.locator('.matrix-table')).to_be_visible()
    assert page.locator('.matrix-table tbody td').count() == 11
    page.evaluate('toggleView()')
    page.select_option('#method-select', 'add')
    expect(page.locator('#cheat-record-status')).to_contain_text('not available')
    assert page.locator('.book-card').count() == 0, 'Missing methods never use a different method'
    page.select_option('#method-select', '')
    expect(page.locator('.units-badge').first).to_have_text('+20%')

    # An old selection must not overwrite the current one after a delayed response.
    started, release = hold('record_nba_long.js')
    page.select_option('#odds-type', 'longshots')
    assert started.wait(2)
    page.select_option('#selSport', 'nhl')
    ready(page)
    assert page.evaluate("Object.keys(RECORD).join() === 'nhl'")
    expect(page.locator('.market-name').first).to_have_text('sog')
    expect(page.locator('.units-badge').first).to_have_text('+60%')
    release.set()
    page.wait_for_timeout(100)
    expect(page.locator('.market-name').first).to_have_text('sog')

    # HTTP failure, visible retry, and a successful fresh download.
    state['failures']['record_nhl.js'] = 503
    page.select_option('#odds-type', 'all')
    retry = page.locator('#cheat-record-status').get_by_role('button', name='Retry')
    expect(retry).to_be_visible()
    assert page.evaluate('recordWorker === null && recordTimer === null')
    assert page.locator('.entry').count() == 0, 'Do not display stale data under a new selection'
    state['failures'].clear()
    retry.click()
    ready(page)
    expect(page.locator('.units-badge').first).to_have_text('+40%')
    assert state['requests'].count('record_nhl.js') == 2

    # Restoring a page interrupted during download resumes loading.
    state['held'].pop('record_nba.js')
    started, release = hold('record_nba.js')
    page.select_option('#selSport', 'nba')
    assert started.wait(2)
    page.evaluate("dispatchEvent(new Event('pagehide'))")
    assert page.evaluate('recordWorker === null && recordTimer === null')
    release.set()
    state['held'].pop('record_nba.js')
    page.evaluate("dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true}))")
    ready(page)
    expect(page.locator('.units-badge').first).to_have_text('+20%')
    # Zero returns are omitted by the existing renderer, including before the
    # preview limit is applied. Otherwise zeros can hide valid negative results.
    page.evaluate('''() => {
        RECORD = {nba:{probit:{best:Object.fromEntries(Array.from({length:10}, (_,i) =>
            [`pts-vs-ref${i}`, {All:{roi:i < 7 ? 0 : -i, wins:80, losses:40, profit:0, kelly:0}}]))}}};
        METHOD = 'probit'; initFilters(); renderDashboard();
    }''')
    assert page.locator('.entry').count() == 3
    expect(page.locator('.units-badge').first).to_have_text('-7%')
    assert not errors, errors
    page.close()
    print(f'PASS {width}px: delayed load, filters, full results, matrix, links, stale response, retry and page restore.', flush=True)


def check_failures(browser, origin):
    state['held'], state['failures'] = {}, {'cheat-record-worker.js': 404}
    page, errors = setup_page(browser, 390)
    page.goto(f'{origin}/cheat.html?sport=nba')
    expect(page.locator('#cheat-record-status button')).to_have_text('Retry')
    state['failures'].clear()
    page.locator('#cheat-record-status button').click()
    ready(page)
    page.close()
    assert not errors, errors

    started, release = hold('record_nba.js')
    page, errors = setup_page(browser, 390)
    page.add_init_script('''const nativeTimeout = window.setTimeout;
        window.setTimeout = (fn, ms, ...args) => nativeTimeout(fn, ms === 30000 ? 300 : ms, ...args);''')
    page.goto(f'{origin}/cheat.html?sport=nba')
    assert started.wait(2)
    expect(page.locator('#cheat-record-status button')).to_have_text('Retry')
    assert page.evaluate('recordWorker === null && recordTimer === null')
    release.set()
    state['held'].clear()
    page.locator('#cheat-record-status button').click()
    ready(page)
    assert not errors, errors
    page.close()
    print('PASS: worker unavailable and network timeout both recover through Retry.', flush=True)


def main():
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(SITE)))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            origin = f'http://127.0.0.1:{server.server_port}'
            for width in [390, 320, 1280]:
                check(browser, origin, width)
            check_failures(browser, origin)
            browser.close()
    finally:
        for _, release in state['held'].values(): release.set()
        server.shutdown()


if __name__ == '__main__':
    main()
