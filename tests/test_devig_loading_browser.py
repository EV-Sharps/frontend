"""Chunked reports load only the chosen dates/source, without changing results."""
from functools import partial
from hashlib import sha256
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import gzip
import json
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright
from test_devig_opening_browser import cell, compact

ROOT = Path(__file__).resolve().parents[1]


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def fixture(sport='nhl', indexed=True):
    sources, parts, payloads, choices = {}, [], {}, {}
    for source in ['archive', 'opening']:
        prop = {'nhl': 'atgs', 'nfl': 'attd', 'nba': 'pts'}[sport]
        rows = [cell(date='2026-12-01', book='dk', prop=prop, profit_units=11 if source == 'archive' else 100),
                cell(date='2026-12-09', book='fd', prop=prop, profit_units=3 if source == 'archive' else 7)]
        metadata = dict(version=1, sport=sport, price_source=source, kelly_version=1, share_odds_version=1,
                        window=dict(start='2026-12-01', end='2026-12-09', days=9),
                        references=[dict(id='pn;1', name='Pinnacle', books=['pn'])],
                        methods=[dict(id='worst', name='Worst-case')], cells=[], best_cells=[])
        sources[source] = metadata
        choices[source] = dict(books=['dk', 'fd'], props=[prop], strategies=[['pn;1', 'worst']],
                               book_props=[['dk', prop], ['fd', prop]])
        for row in rows:
            payload = compact(dict(metadata, cells=[row]))
            raw = json.dumps(payload).encode()
            digest = sha256(raw).hexdigest()
            dataset = f'devig_results_{sport}_part_{digest}'
            descriptor = dict(dataset=dataset, digest=digest, source=source, cells=1, best_cells=0,
                              raw_bytes=len(raw), gzip_bytes=len(gzip.compress(raw)))
            if indexed:
                descriptor.update(start=row['date'], end=row['date'])
            parts.append(descriptor)
            payloads[dataset] = payload
    sources['archive']['opening_report'] = sources['opening']
    manifest = dict(version=3, sport=sport, report_encoding='chunked-indexed-v1',
                    report=sources['archive'], parts=parts)
    if indexed:
        manifest.update(range_index_version=1, filter_options=choices)
    return manifest, payloads


def run(browser, origin, width):
    page = browser.new_page(viewport=dict(width=width, height=900))
    errors, reads, held = [], [], []
    state = dict(fail=False, hold=False)
    manifest, payloads = fixture()
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script("""window.EventSource = undefined;
      const RealDate = Date; window.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : ['2026-12-10T15:00:00Z'])); }
        static now() { return RealDate.parse('2026-12-10T15:00:00Z'); }
      };""")

    def route(request):
        url = request.request.url
        if '/api/devig-results' in url:
            query = parse_qs(urlparse(url).query)
            part = query.get('part', [None])[0]
            reads.append(part)
            if part and payloads[part]['cell_dictionaries']['date'] == ['2026-12-01']:
                if state['fail']:
                    request.fulfill(status=503, json={'error': 'temporarily unavailable'})
                    return
                if state['hold']:
                    held.append(request)
                    return
            request.fulfill(json=payloads[part] if part else manifest)
        elif url.startswith(origin):
            request.continue_()
        else:
            request.fulfill(body='', content_type='application/javascript')

    page.route('**/*', route)
    page.goto(origin + '/devig-results.html?preview=1')
    expect(page.locator('#summary-profit')).to_have_text('+3.00u')
    assert len(reads) == 2 and reads[0] is None  # Manifest + one recent archive part.
    page.locator('#book-filter-button').click()
    expect(page.locator('#book-filter-options input[value="dk"]')).to_be_visible()
    page.keyboard.press('Escape')
    page.locator('#best-performers').click()
    page.select_option('#performers-method', 'worst')
    expect(page.locator('#performers-rows tr')).to_have_count(2)  # Empty older book stays visible.
    expect(page.locator('#performers-rows tr[data-book="dk"]')).to_contain_text('-')
    page.locator('#performers-close').click()

    # A failed wider load must not export an incomplete season.
    state['fail'] = True
    page.select_option('#date-preset', 'published')
    expect(page.locator('#request-status')).to_contain_text('previously loaded report')
    expect(page.locator('#summary-profit')).to_have_text('+3.00u')
    expect(page.locator('#export')).to_be_disabled()
    expect(page.locator('#best-performers')).to_be_disabled()
    state['fail'] = False
    page.locator('#refresh').click()
    expect(page.locator('#summary-profit')).to_have_text('+14.00u')
    expect(page.locator('#export')).to_be_enabled()
    with page.expect_download() as download:
        page.locator('#export').click()
    assert '2026-12-01' in Path(download.value.path()).read_text(encoding='utf-8')
    before = len(reads)
    page.select_option('#date-preset', 'l7')
    expect(page.locator('#summary-profit')).to_have_text('+3.00u')
    assert len(reads) == before  # Narrowing a complete scope requires no fetch.
    page.select_option('#price-source', 'opening')
    expect(page.locator('#summary-profit')).to_have_text('+7.00u')
    assert len(reads) == before + 1
    assert payloads[reads[-1]]['price_source'] == 'opening'

    # Cancel a slow expansion by returning to the already-loaded L7 view.
    state['hold'] = True
    page.select_option('#date-preset', 'published')
    expect(page.locator('#export')).to_be_disabled()
    page.wait_for_function("document.querySelector('#refresh').disabled")
    page.select_option('#date-preset', 'l7')
    expect(page.locator('#export')).to_be_enabled()
    expect(page.locator('#summary-profit')).to_have_text('+7.00u')
    state['hold'] = False
    assert held, 'A date-expansion request must be in flight before cancellation.'
    for request in held:
        request.abort()
    page.select_option('#date-preset', 'published')
    expect(page.locator('#summary-profit')).to_have_text('+107.00u')
    expect(page.locator('#request-status')).to_be_hidden()

    # Empty dates are valid and must not fall back to the previously loaded data.
    page.evaluate("""() => {
      document.querySelector('#date-start').value = '2026-12-02';
      document.querySelector('#date-end').value = '2026-12-03';
      document.querySelector('#date-end').dispatchEvent(new Event('change'));
    }""")
    expect(page.locator('#summary-settled')).to_have_text('0')
    page.locator('#reset-filters').click()
    expect(page.locator('#summary-profit')).to_have_text('+7.00u')
    assert not errors, errors
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    page.close()


def defaults(browser, origin):
    for sport, indexed, opening, expected, count in [('nfl', True, False, '+14.00u', 3),
        ('nba', True, False, '+3.00u', 2), ('nhl', False, False, '+3.00u', 3),
        ('nhl', True, True, '+7.00u', 2)]:
        manifest, payloads = fixture(sport, indexed)
        page = browser.new_page()
        reads = []
        page.add_init_script("""window.EventSource = undefined;
          const RealDate = Date; window.Date = class extends RealDate {
            constructor(...args) { super(...(args.length ? args : ['2026-12-10T15:00:00Z'])); }
            static now() { return RealDate.parse('2026-12-10T15:00:00Z'); }
          };""")
        if opening:
            page.add_init_script("localStorage.setItem('devig_results_price_source', 'opening')")

        def route(request):
            url = request.request.url
            if '/api/devig-results' in url:
                part = parse_qs(urlparse(url).query).get('part', [None])[0]
                reads.append(part)
                request.fulfill(json=payloads[part] if part else manifest)
            elif url.startswith(origin):
                request.continue_()
            else:
                request.fulfill(body='', content_type='application/javascript')

        page.route('**/*', route)
        page.goto(origin + f'/devig-results.html?preview=1&sport={sport}')
        expect(page.locator('#summary-profit')).to_have_text(expected)
        assert len(reads) == count
        assert all(payloads[part]['price_source'] == ('opening' if opening else 'archive') for part in reads if part)
        expect(page.locator('#date-preset')).to_have_value('season' if sport == 'nfl' else 'l7')
        page.close()
    print('NFL/NBA defaults, older manifests and saved opening preference passed.', flush=True)


if __name__ == '__main__':
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=str(ROOT)))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            for width in [1440, 390]:
                run(browser, f'http://127.0.0.1:{server.server_port}', width)
                print(f'Chunked loading passed at {width}px.', flush=True)
            defaults(browser, f'http://127.0.0.1:{server.server_port}')
            browser.close()
    finally:
        server.shutdown()
