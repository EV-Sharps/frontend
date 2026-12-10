"""Offline checks for multi-book devig results on desktop and mobile."""
from copy import deepcopy
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import gettempdir
from threading import Thread

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def fixture():
    def cell(book, profit):
        return dict(date='2026-12-09', book=book, prop='atgs', reference='pn;1', method='worst',
                    odds_band='+100 to +199', selected=3, wins=2, losses=1, pushes=0,
                    pending=0, ungraded=0, profit_units=profit, ev_sum=30)
    report = dict(version=1, sport='nhl', window=dict(start='2026-12-03', end='2026-12-09', days=7),
                  references=[dict(id='pn;1', name='Pinnacle', books=['pn'])],
                  methods=[dict(id='worst', name='Worst-case')],
                  cells=[cell('fd', 3), cell('dk', -1), cell('hr', 9)], best_cells=[cell('best', 50)])
    opening = deepcopy(report)
    opening['price_source'] = 'opening'
    opening['cells'][0]['profit_units'] = 5
    report['opening_report'] = opening
    return report


def run(browser, origin, width):
    page = browser.new_page(viewport=dict(width=width, height=900))
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    payload = fixture()
    page.add_init_script("window.EventSource = undefined;")
    page.add_init_script("""const RealDate = Date; window.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : ['2026-12-10T15:00:00Z'])); }
      static now() { return RealDate.parse('2026-12-10T15:00:00Z'); }
    };""")

    def route(request):
        url = request.request.url
        if '/api/devig-results' in url:
            request.fulfill(json=payload)
        elif url.startswith(origin):
            request.continue_()
        else:
            request.fulfill(body='', content_type='application/javascript')

    page.route('**/*', route)
    page.goto(origin + '/devig-results.html?preview=1')
    expect(page.locator('#summary-profit')).to_have_text('+11.00u')
    menu = page.locator('#book-filter-menu')
    button = page.locator('#book-filter-button')
    button.click()
    expect(menu).to_be_visible()
    fd = menu.locator('input[value="fd"]')
    dk = menu.locator('input[value="dk"]')
    fd.click()  # The first click from All selects just this book.
    expect(page.locator('#summary-profit')).to_have_text('+3.00u')
    dk.check()
    expect(page.locator('#summary-profit')).to_have_text('+2.00u')
    expect(page.locator('#summary-settled')).to_have_text('6')
    expect(page.locator('#book-filter-value')).to_have_text('2 books')
    expect(button).to_have_attribute('title', 'FanDuel + DraftKings')
    expect(page.locator('#offer-note')).to_contain_text('separate offers')
    assert page.evaluate("new URL(location).searchParams.get('book')") == 'fd,dk'
    box = menu.bounding_box()
    assert box['x'] >= 0 and box['x'] + box['width'] <= width
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    page.screenshot(path=str(Path(gettempdir()) / f'devig-books-{width}.png'))
    page.keyboard.press('Escape')
    expect(menu).to_be_hidden()
    expect(button).to_be_focused()
    page.locator('#min-settled').fill('1')
    page.locator('#min-settled').press('Tab')
    assert page.locator('#book-rows [data-segment="hr"]').count() == 0
    assert page.locator('#book-rows [data-segment="fd"]').count() == 1
    assert page.locator('#book-rows [data-segment="dk"]').count() == 1
    with page.expect_download() as download:
        page.locator('#export').click()
    assert '"fd,dk"' in Path(download.value.path()).read_text(encoding='utf-8')
    page.locator('#best-performers').click()
    page.select_option('#performers-method', 'worst')
    expect(page.locator('#performers-scope')).to_contain_text('FanDuel + DraftKings')
    page.locator('#performers-close').click()
    page.reload()
    expect(page.locator('#summary-profit')).to_have_text('+2.00u')
    expect(page.locator('#book-filter-value')).to_have_text('2 books')
    page.select_option('#price-source', 'opening')
    expect(page.locator('#summary-profit')).to_have_text('+4.00u')
    button.click()
    menu.locator('[data-book-mode="best"]').click()
    expect(page.locator('#summary-profit')).to_have_text('+50.00u')
    assert menu.locator('input:checked').count() == 0
    fd.check()
    expect(page.locator('#summary-profit')).to_have_text('+5.00u')
    dk.check()
    page.keyboard.press('Escape')
    # A refreshed source missing one selected book must not silently switch to All.
    payload['opening_report']['cells'] = [cell for cell in payload['opening_report']['cells'] if cell['book'] != 'dk']
    page.locator('#refresh').click()
    expect(page.locator('#summary-profit')).to_have_text('+5.00u')
    expect(page.locator('#book-filter-value')).to_have_text('2 books')
    button.click()
    expect(menu.locator('label').filter(has_text='DraftKings')).to_contain_text('(no offers)')
    menu.locator('[data-book-mode="none"]').click()
    expect(page.locator('#summary-settled')).to_have_text('0')
    expect(page.locator('#book-filter-value')).to_have_text('No books selected')
    menu.locator('[data-book-mode=""]').click()
    expect(page.locator('#summary-profit')).to_have_text('+14.00u')
    fd.focus()
    page.keyboard.press('Space')
    expect(page.locator('#summary-profit')).to_have_text('+5.00u')
    page.keyboard.press('Escape')
    page.locator('#reset-filters').click()
    expect(page.locator('#book-filter-value')).to_have_text('All books')
    assert page.evaluate("new URL(location).searchParams.has('book')") is False
    button.click()
    page.locator('#page-title').click()
    expect(menu).to_be_hidden()
    assert not errors, errors
    page.close()
    print(f'PASS {width}px: multi-book totals, CSV, share view, URLs, source changes, refresh, empty/best/all and keyboard', flush=True)


server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=str(ROOT)))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        for width in (1440, 390, 320):
            run(browser, f'http://127.0.0.1:{server.server_port}', width)
        browser.close()
finally:
    server.shutdown()
    server.server_close()
