"""Check the real table zoom control, header sizing and draggable scrollbars."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import argparse
import re
import tempfile

from playwright.sync_api import sync_playwright, expect


ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--frontend', type=Path, default=ROOT)
    parser.add_argument('--overlay', type=Path)
    args = parser.parse_args()
    root = args.frontend.resolve()
    overlay = args.overlay.resolve() if args.overlay else None
    artifacts = overlay or Path(tempfile.mkdtemp(prefix='table-scrollbar-'))

    class Handler(SimpleHTTPRequestHandler):
        def log_message(self, *_): pass
        def translate_path(self, path):
            original = Path(super().translate_path(path))
            staged = overlay / original.relative_to(root) if overlay else original
            return str(staged if staged.is_file() else original)
        def handle(self):
            try: super().handle()
            except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError): pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(root)))
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with sync_playwright() as p:
            # Playwright otherwise hides the actual native scrollbars.
            browser = p.chromium.launch(ignore_default_args=['--hide-scrollbars'])
            for name in ['main', 'atgs']:
                page = browser.new_page(viewport={'width': 1163, 'height': 960})
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.add_init_script('window.EventSource = undefined;')
                page.route('https://**/*', lambda r: r.fulfill(body='', content_type='application/javascript'))
                page.route('**/auth.js', lambda r: r.fulfill(
                    body=(root/'auth.js').read_text(encoding='utf-8').replace('let ENABLE_AUTH = true;', 'let ENABLE_AUTH = false;'),
                    content_type='application/javascript'))
                page.route(re.compile(r'/record(?:_[a-z]+)*\.js(?:\?.*)?$'), lambda r: r.fulfill(
                    body="var RECORD_UPD='';var RECORD={worst:{best:{}},mult:{best:{}}};", content_type='application/javascript'))
                page.route('**/api/**', lambda r: r.fulfill(json=dict(data=[], games=[], props=[], updated={}, record={}, times={})))
                page.goto(f'http://localhost:{server.server_port}/{name}.html?sport=ncaab&view=table')
                expect(page.locator('#data-status')).to_be_hidden()
                page.locator('.table-refresh-auto input').uncheck()
                page.evaluate('''async () => {
                    const books=['circa','pn','kal','nv','px','poly','fd','mgm','b365','dk','cz','espn','fn','hr','br','bol','bv'];
                    window.scrollbarRows=Array.from({length:150},(_,i)=>({player:'test player '+i,
                        sport:SPORT,team:PAGE==='main'?'sea':'tor',opp:PAGE==='main'?'sf':'bos',
                        game:PAGE==='main'?'sea @ sf':'tor @ bos',start:'2026-12-12T23:00:00Z',dt:'2026-12-12',
                        prop:PAGE==='main'?'spread':'atgs',handicap:PAGE==='main'?3.5:.5,under:false,
                        book:'fd',line:200,fairVal:180,implied:35.71,ev:7.1,kelly:.8,logs:[],hitRates:{},
                        pos:'C',links:{},liquidity:{},bookOdds:Object.fromEntries(books.map(b=>[b,'200/-250']))}));
                    RES={data:scrollbarRows,updated:{},times:{}};
                    TABLE.clearFilter(true);TABLE.clearSort();
                    await TABLE.setData(scrollbarRows);
                    for(const c of TABLE.getColumns()) if(c.getField()?.startsWith('bookOdds.')) c.show();
                    EVPalette.preview('black-gold');
                }''')
                cases = [(1163, scale, view) for scale in [50, 60, 75, 80, 90, 100, 110, 125] for view in ['table','compact']]
                cases += [(width, 75, 'table') for width in [1600,390,320]]
                for width, scale, view in cases:
                    page.set_viewport_size({'width': width, 'height': 960})
                    page.evaluate('''async ({scale,view})=>{
                        await setOddsTableScale(scale);
                        CURRENT_VIEW=view;applyOddsTableView();TABLE.redraw(true);
                        document.querySelector('#table .tabulator-tableholder').scrollLeft=0;
                    }''', dict(scale=scale,view=view))
                    page.wait_for_timeout(100)
                    state = page.evaluate('''()=>{
                        const table=document.querySelector('#table'),h=table.querySelector('.tabulator-tableholder');
                        const r=h.getBoundingClientRect(),t=table.getBoundingClientRect();
                        const container=document.querySelector('#table-container').getBoundingClientRect();
                        return {zoom:Number(getComputedStyle(table).zoom),left:r.left,bottom:r.bottom,width:r.width,
                            tableBottom:t.bottom,containerBottom:container.bottom,footerTop:document.querySelector('footer').getBoundingClientRect().top,
                            clientWidth:h.clientWidth,scrollWidth:h.scrollWidth,barHeight:(h.offsetHeight-h.clientHeight)*Number(getComputedStyle(table).zoom)};
                    }''')
                    assert state['zoom'] == scale/100, (name,scale,state)
                    assert state['bottom'] <= min(state['tableBottom'],state['containerBottom'],state['footerTop']) + .5, (name,scale,view,state)
                    if state['scrollWidth'] > state['clientWidth'] + 1:
                        assert state['barHeight'] >= 6, state
                        thumb = state['clientWidth']**2/state['scrollWidth']*state['zoom']
                        x=state['left']+thumb*.45;y=state['bottom']-state['barHeight']/2
                        page.mouse.move(x,y);page.mouse.down();page.mouse.move(x+60,y,steps=8);page.mouse.up()
                        page.wait_for_function("document.querySelector('#table .tabulator-tableholder').scrollLeft>0")
                    # The vertical virtual rows must still reach the end of the feed.
                    page.evaluate("TABLE.scrollToRow(TABLE.getRows().at(-1),'bottom',false)")
                    expect(page.locator('#table .tabulator-row').last).to_be_visible()
                    if scale == 75 and view == 'table':
                        page.screenshot(path=str(artifacts/f'scrollbar-{name}-{width}.png'))
                    print(f'PASS {name} {width}px {scale}% {view}: scrollbar inside table and draggable', flush=True)
                page.evaluate("CURRENT_VIEW='mobile';applyOddsTableView();initializeCards(scrollbarRows)")
                expect(page.locator('#table')).to_be_hidden()
                expect(page.locator('#card-container .data-card').first).to_be_visible()
                assert not errors, errors
                page.close()
            browser.close()
    finally:
        server.shutdown();server.server_close();thread.join()


if __name__ == '__main__': main()
