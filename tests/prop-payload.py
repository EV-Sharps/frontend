"""Compare full/compact member feeds in Chromium or WebKit without a live login.

python -B tests/prop-payload.py [--webkit-executable PATH]
Optional --feed PATH --compact PATH --pako PATH tests a real snapshot and history.
The input files are local only; no member credentials or feeds are committed.
"""
import argparse
from functools import partial
import gzip
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
from threading import Thread
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def fixtures():
    context = {'oppRank': {'opp-pass-yds': {'rank': 3}}, 'usage': {'latest_week': 10},
               'logs': [10, 15, 0, 20], 'homeLogs': [10, 0], 'awayLogs': [15, 20],
               'links': {}, 'liquidity': {}}
    rows = [dict(player=f'fixture {i}', sport='nfl', team='buf', opp='nyj', game='buf @ nyj',
                 pos='WR', prop='rec', handicap='2.5', under=bool(i % 2),
                 bookOdds={'fd': '120/-140', 'dk': '110/-130', 'pn': '100/-120'}, **context)
            for i in range(5000)]
    feed = {'data': rows, 'games': ['buf @ nyj'], 'props': ['rec'], 'updated': {}, 'times': {}}
    shared = {key: [value] for key, value in context.items() if key != 'liquidity'}
    packed = {'format': 'odds-v1', 'contentId': 'a' * 64, 'shared': shared,
              'feed': {**feed, 'data': [[{k: v for k, v in row.items() if k not in shared},
                                        {key: 0 for key in shared}] for row in rows]}}
    return json.dumps(feed).encode(), json.dumps(packed).encode()


class Handler(SimpleHTTPRequestHandler):
    payload = b''
    def log_message(self, *_args): pass
    def do_GET(self):
        if self.path.startswith('/api/nfl'):
            assert 'format=compact-v1' in self.path
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Encoding', 'gzip')
            self.send_header('Content-Length', str(len(self.payload)))
            self.end_headers()
            self.wfile.write(self.payload)
        else:
            super().do_GET()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--webkit-executable')
    parser.add_argument('--feed', type=Path)
    parser.add_argument('--compact', type=Path)
    parser.add_argument('--pako', type=Path)
    args = parser.parse_args()
    assert bool(args.feed) == bool(args.compact), 'Supply both real feed paths'
    payloads = [args.feed.read_bytes(), args.compact.read_bytes()] if args.feed else fixtures()
    expected_rows = len(json.loads(payloads[0])['data'])
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(ROOT)))
    thread = Thread(target=server.serve_forever, daemon=True); thread.start()
    try:
        with sync_playwright() as p:
            browser = p.webkit.launch(executable_path=args.webkit_executable) if args.webkit_executable else p.chromium.launch()
            previous = None
            for mode, payload in zip(['plain', 'compact'], payloads):
                Handler.payload = gzip.compress(payload)
                page = browser.new_page(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True)
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.add_init_script('window.EventSource=undefined;')
                page.route('https://**/*', lambda route: route.fulfill(body='', content_type='application/javascript'))
                if args.pako:
                    page.route('**/pako.min.js', lambda route: route.fulfill(body=args.pako.read_bytes(), content_type='application/javascript'))
                page.route('**/shared.js', lambda route: route.fulfill(
                    body=(ROOT/'shared.js').read_text(encoding='utf-8') + '\nAPI_BASE=location.origin;',
                    content_type='application/javascript'))
                auth = (ROOT/'auth.js').read_text(encoding='utf-8').replace('let ENABLE_AUTH = true;', 'let ENABLE_AUTH = false;')
                auth += '\nconst originalInit=initPageData;initPageData=function(){ENABLE_AUTH=true;CURR_USER={id:"fixture",tier:"sharp",metadata:{}};return originalInit();};'
                page.route('**/auth.js', lambda route: route.fulfill(body=auth, content_type='application/javascript'))
                if not args.feed:
                    page.route(re.compile(r'/record_nfl\.js$'), lambda route: route.fulfill(
                        body='var RECORD_UPD="";var RECORD={};', content_type='application/javascript'))
                page.goto(f'http://localhost:{server.server_port}/nfl.html?view=table&devig=pn&weight=1', timeout=60000)
                page.wait_for_function('window.LAST_ODDS_TIMING', timeout=60000)
                assert page.evaluate('RES.data.length') == expected_rows
                page.evaluate('fetchProps.autoRefreshEnabled=false')
                if args.pako:
                    page.wait_for_function('Object.keys(HEATMAP.xy||{}).length>0 && !heatmapLoadState.pending', timeout=60000)
                # Rendered DOM stays bounded even though every line remains available.
                assert page.locator('.tabulator-row').count() < 300
                initial = page.evaluate('LAST_ODDS_TIMING')
                print(mode, 'initial timing', initial, flush=True)
                if not args.webkit_executable:
                    client = page.context.new_cdp_session(page)
                    client.send('HeapProfiler.collectGarbage')
                    print(mode, 'JS heap bytes', client.send('Runtime.getHeapUsage')['usedSize'], flush=True)
                signature = page.evaluate('''async () => {
                    const summarize=()=>TABLE.getRows('active').map(r=>r.getData()).map(r=>[r.player,r.prop,r.handicap,r.under,r.book,r.line,r.ev]);
                    const original=summarize();
                    const first=TABLE.getRows('active')[0].getData();
                    const firstROI=getRowROI(first);
                    METHOD='probit';document.getElementById('method-select').value='probit';
                    await changeFilter();
                    const probit=summarize();
                    const book=document.getElementById('book-select');book.value='dk';
                    await changeFilter();const draftKings=summarize();
                    const before=RES; await fetchProps();
                    if(RES!==before)throw Error('unchanged feed replaced');
                    return {original,probit,draftKings,firstROI};
                }''')
                if previous is not None: assert signature == previous, 'Compact feed changed odds, filters or ROI'
                previous = signature
                # Exercise a real touch control after the large render and a refresh.
                page.locator('#book-filter-button').tap()
                assert page.locator('#book-options').is_visible()
                page.locator('#book-filter-button').tap()
                await_cards = page.evaluate('''async () => {
                    await changeView('mobile');
                    return {count:document.querySelectorAll('#card-container .data-card').length,
                        rows:ALL_CARD_DATA.length};
                }''')
                assert await_cards['rows'] > 0
                assert 0 < await_cards['count'] <= 40, await_cards
                next_batch = page.evaluate('''() => {
                    const viewport=document.getElementById('table-container');
                    viewport.scrollTop=viewport.scrollHeight;
                    handleScroll();
                    return document.querySelectorAll('#card-container .data-card').length;
                }''')
                assert await_cards['count'] < next_batch <= await_cards['count'] + 40
                # Opening directly in saved Cards view used to drain the whole
                # member feed too; switching views alone isn't enough coverage.
                page.goto(f'http://localhost:{server.server_port}/nfl.html?view=mobile&devig=pn&weight=1', timeout=60000)
                page.wait_for_function('window.LAST_ODDS_TIMING', timeout=60000)
                initial_cards = page.locator('#card-container .data-card').count()
                assert 0 < initial_cards <= 40, initial_cards
                assert page.evaluate('RES.data.length') == expected_rows
                print(mode, 'initial cards', initial_cards, 'of', page.evaluate('ALL_CARD_DATA.length'), flush=True)
                assert not errors, errors
                page.close()
            browser.close()
        print(f'PASS: {expected_rows} NFL rows; identical EV, devig/book filters, ROI and unchanged refresh.', flush=True)
    finally:
        server.shutdown(); server.server_close(); thread.join()


if __name__ == '__main__': main()
