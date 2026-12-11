"""Offline footer parlay builder integration on real odds pages; optional staged overlay."""
from copy import deepcopy
from datetime import datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import argparse
import re
import tempfile
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 12, 11, 18, tzinfo=timezone.utc)


def fixture():
    books = dict(fd='400/-600',dk='350/-500',mgm='200/-300',b365='200/-300',pn='200/-300',
                 bol='200/-300',br='200/-300',kambi='200/-300',hr='200/-300',bv='200/-300',
                 cz='200/-300',fn='200/-300',espn='200/-300',circa='200/-300',fl='200/-300',re='200/-300')
    rows = []
    for i, (player, game, team) in enumerate([('alpha scorer','tor @ bos','tor'),('same game scorer','tor @ bos','bos'),
                                            ('bravo scorer','nyr @ nj','nyr'),('charlie scorer','la @ sj','la')]):
        rows.append(dict(player=player, sport='nhl', game=game, team=team, opp=game.split(' @ ')[1],
                         prop='atgs', handicap=.5, under=False, ouIdx=0, dt='2026-12-11',
                         book='fd', line=400, fairVal=300, implied=25, ev=25, kelly=1,
                         pos='C', logs=[], hitRates={}, links={}, liquidity={},
                         bookOdds=books.copy()))
    return dict(data=rows, games=list(dict.fromkeys(r['game'] for r in rows)), props=['atgs'],
                updated={book:'2026-12-11T17:59:00Z' for book in books},
                times={r['game']:'2026-12-11T23:00:00Z' for r in rows})


def main():
    args = argparse.ArgumentParser()
    args.add_argument('--frontend', type=Path, default=ROOT)
    args.add_argument('--overlay', type=Path)
    opts = args.parse_args()
    root, overlay = opts.frontend.resolve(), opts.overlay.resolve() if opts.overlay else None
    artifacts = overlay or Path(tempfile.mkdtemp(prefix='parlay-builder-'))
    class Handler(SimpleHTTPRequestHandler):
        def log_message(self, *_): pass
        def translate_path(self, path):
            original=Path(super().translate_path(path))
            staged=overlay/original.relative_to(root) if overlay else original
            return str(staged if staged.is_file() else original)
        def handle(self):
            try: super().handle()
            except (ConnectionResetError,ConnectionAbortedError,BrokenPipeError): pass
    server=ThreadingHTTPServer(('127.0.0.1',0),partial(Handler,directory=str(root)))
    thread=Thread(target=server.serve_forever,daemon=True);thread.start()
    try:
        with sync_playwright() as p:
            browser=p.chromium.launch()
            for width in [1280,390,320]:
                page=browser.new_page(viewport={'width':width,'height':844})
                page.set_default_timeout(10000);page.clock.set_fixed_time(NOW)
                errors=[];page.on('pageerror',lambda error:errors.append(str(error)))
                page.add_init_script('window.EventSource = undefined;')
                page.route('https://**/*',lambda route:route.fulfill(body='',content_type='application/javascript'))
                page.route('**/auth.js',lambda route:route.fulfill(body=(root/'auth.js').read_text(encoding='utf-8').replace('let ENABLE_AUTH = true;','let ENABLE_AUTH = false;'),content_type='application/javascript'))
                page.route(re.compile(r'/record(?:_[a-z]+)*\.js(?:\?.*)?$'),lambda route:route.fulfill(body="var RECORD_UPD='';var RECORD={worst:{best:{}},mult:{best:{}}};",content_type='application/javascript'))
                page.route('**/api/**',lambda route:route.fulfill(json=dict(data=[],games=[],props=[],updated={},record={},times={})))
                page.goto(f'http://localhost:{server.server_port}/atgs.html?view=compact')
                expect(page.locator('#parlay-builder-toggle')).to_be_visible()
                expect(page.locator('#data-status')).to_be_hidden()
                page.locator('.table-refresh-auto input').uncheck()
                def install(payload):
                    page.evaluate('''async payload => {
                        RES=payload; UPDATED[PAGE]=payload.updated;
                        TABLE.clearFilter(true);TABLE.clearSort();
                        TABLE.setColumns([{title:'Player',field:'player',width:190,formatter:playerFormatter},
                          {title:'FD',field:'bookOdds.fd',width:100,formatter:evOddsFormatter},
                          {title:'DK',field:'bookOdds.dk',width:100,formatter:evOddsFormatter}]);
                        await TABLE.setData(payload.data);
                        window.dispatchEvent(new Event('odds-rendered'));
                    }''',payload)
                payload=fixture();install(payload)
                # Use the site's actual fee helpers rather than treating raw PM quotes as fee-inclusive.
                fees = page.evaluate('''() => {
                    const row={...RES.data[0],bookOdds:{kal:'200/-250',px:'200/-250',nv:'200/-250'}};
                    const ctx={sport:SPORT,page:PAGE,times:RES.times,updated:RES.updated,fees:BOOK_FEE_FUNCTIONS};
                    const leg=ParlayBuilder.makeLeg(row,ctx);
                    return Object.keys(row.bookOdds).map(book=>[leg.quotes[book].odds,Number(BOOK_FEE_FUNCTIONS[book](row.bookOdds[book],row,PAGE).split('/')[0])]);
                }''')
                assert all(actual==expected for actual,expected in fees),fees
                launch=page.locator('#parlay-builder-toggle');panel=page.locator('#parlay-builder-panel')
                expect(panel).to_be_hidden()
                launch.click();expect(panel).to_be_visible()
                buttons=page.locator('#table .pb-add')
                expect(buttons).to_have_count(4)
                buttons.nth(0).click()
                expect(panel.locator('.pb-leg')).to_have_count(1)
                expect(buttons.nth(1)).to_be_disabled()
                expect(buttons.nth(0)).to_have_attribute('aria-pressed','true')
                buttons.nth(2).click()
                panel.locator('[data-pb-remove]').last.click()
                expect(panel.locator('.pb-leg')).to_have_count(1)
                buttons.nth(0).click()
                expect(panel.locator('.pb-leg')).to_have_count(0)
                expect(buttons.nth(1)).to_be_enabled()
                buttons.nth(0).click();buttons.nth(2).click()
                expect(panel.locator('[data-pb-total]')).to_have_text('+2400')
                expect(panel.locator('[data-pb-fair]')).to_have_text('+1500')
                expect(panel.locator('[data-pb-kelly]')).to_have_text('0.59u')
                expect(panel.locator('[data-pb-kelly-dollars]')).to_have_text('$58.59')
                reference=panel.locator('#pb-fair-reference')
                expect(reference).to_have_value('')
                preferences=page.evaluate('({devig:DEVIG,weight:WEIGHT,method:METHOD})')
                expected=page.evaluate('''() => {
                    const p=getFV(RES.data[0].bookOdds.fd,false)*getFV(RES.data[2].bookOdds.fd,false);
                    const ev=(p*25-1)*100;
                    return {fair:'+'+Math.round((1/p-1)*100),ev:(ev>0?'+':'')+ev.toFixed(1)+'%',kelly:Math.max(0,ev/24*getKellyFraction()).toFixed(2)+'u'};
                }''')
                reference.select_option('fd')
                expect(panel.locator('[data-pb-fair]')).to_have_text(expected['fair'])
                expect(panel.locator('[data-pb-ev]')).to_have_text(expected['ev'])
                expect(panel.locator('[data-pb-kelly]')).to_have_text(expected['kelly'])
                expect(panel.locator('[data-pb-total]')).to_have_text('+2400')
                assert page.evaluate('({devig:DEVIG,weight:WEIGHT,method:METHOD})') == preferences
                # A selected reference remains explicit when one leg loses its quote.
                missing_reference=deepcopy(payload);del missing_reference['data'][2]['bookOdds']['fd']
                install(missing_reference)
                expect(reference).to_have_value('fd')
                expect(reference.locator('option[value="fd"]')).to_be_disabled()
                expect(panel.locator('[data-pb-fair]')).to_have_text('—')
                expect(panel.locator('[data-pb-ev]')).to_have_text('—')
                expect(panel.locator('[data-pb-kelly]')).to_have_text('—')
                expect(panel.locator('.pb-reference-unavailable')).to_contain_text('Fanduel')
                expect(panel.locator('[data-pb-total]')).to_have_text('+1925')
                stale_reference=deepcopy(payload);stale_reference['updated']['fd']='2026-12-11T17:00:00Z'
                install(stale_reference)
                expect(panel.locator('[data-pb-fair]')).to_have_text('—')
                install(payload)
                expect(panel.locator('[data-pb-fair]')).to_have_text(expected['fair'])
                reference.select_option('')
                expect(panel.locator('[data-pb-fair]')).to_have_text('+1500')
                assert '2026-12-11' not in panel.locator('.pb-legs').inner_text()
                if width == 1280:
                    assert panel.bounding_box()['width'] == 440
                details=panel.locator('.pb-leg-details').first.bounding_box()
                price=panel.locator('.pb-leg-price').first.bounding_box()
                assert price['x'] >= details['x']+details['width'],(details,price)
                # The bottom grid starts at three rows; expansion keeps every book selectable.
                expect(panel.locator('[data-pb-book]')).to_have_count(9)
                expand=panel.locator('[data-pb-expand-books]')
                expect(expand).to_have_text('Show all 16 books')
                expand.click()
                expect(panel.locator('[data-pb-book]')).to_have_count(16)
                expect(expand).to_have_attribute('aria-expanded','true')
                page.wait_for_function("[...document.querySelectorAll('#parlay-builder-panel .pb-book-logo')].every(img=>img.complete && img.naturalWidth>0)")
                panel.locator('[data-pb-book]').last.click()
                expect(panel.locator('[data-pb-total]')).to_have_text('+800')
                expand.click()
                expect(panel.locator('[data-pb-book]')).to_have_count(9)
                expect(panel.locator('[data-pb-total]')).to_have_text('+800')
                panel.locator('[data-pb-book="fd"]').click()
                page.evaluate("kellyPageOverrides.set(kellyPageKey(),.5);window.dispatchEvent(new Event('odds-rendered'))")
                expect(panel.locator('[data-pb-kelly]')).to_have_text('1.17u')
                page.evaluate("kellyPageOverrides.set(kellyPageKey(),.25);window.dispatchEvent(new Event('odds-rendered'))")
                expect(panel.locator('[data-pb-kelly]')).to_have_text('0.59u')
                panel.locator('#pb-stake').fill('20')
                expect(panel.locator('[data-pb-return]')).to_have_text('$500.00')
                panel.locator('[data-pb-book="dk"]').click()
                expect(panel.locator('[data-pb-total]')).to_have_text('+1925')
                launch.click();expect(panel).to_be_hidden()
                expect(page.locator('#table .tabulator-cell[tabulator-field="_parlay"]').first).to_be_hidden()
                launch.click();expect(panel.locator('.pb-leg')).to_have_count(2)
                assert page.evaluate("TABLE.getColumns().filter(c=>c.getField()==='_parlay').length") == 1
                # Column rebuilds and a live feed refresh retain the picks, update quotes, and add one column.
                changed=deepcopy(payload);changed['data'][2]['bookOdds']['fd']='200/-300'
                install(changed)
                expect(page.locator('#table .pb-add')).to_have_count(4)
                panel.locator('[data-pb-book="fd"]').click()
                expect(panel.locator('[data-pb-total]')).to_have_text('+1400')
                expect(panel.locator('[data-pb-kelly]')).to_have_text('0.00u')
                reference.select_option('fd')
                page.evaluate("EVPalette.preview('merlot')")
                page.wait_for_function("[...document.querySelectorAll('#parlay-builder-panel .pb-book-logo')].every(img=>img.complete && img.naturalWidth>0)")
                assert panel.locator('.pb-book-grid .pb-book-logo').first.is_visible()
                page.evaluate("document.querySelector('#parlay-builder-panel .pb-content').scrollTop=0")
                panel.screenshot(path=str(artifacts/f'parlay-{width}.png'))
                page.screenshot(path=str(artifacts/f'parlay-page-{width}.png'))
                bounds=panel.bounding_box();refresh=page.locator('#table-refresh-controls').bounding_box();toggle=launch.bounding_box()
                assert bounds['x'] >= 0 and bounds['x']+bounds['width'] <= width+1, bounds
                assert bounds['y'] >= 0 and bounds['y']+bounds['height'] <= toggle['y']+1, (bounds,toggle)
                assert refresh['x'] < toggle['x'] and refresh['x']+refresh['width'] <= toggle['x']+1,(refresh,toggle)
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth+1')
                # No quote may be retained after a selected row disappears.
                missing=deepcopy(changed);missing['data']=missing['data'][:2]
                install(missing)
                expect(panel.locator('.pb-unavailable')).to_have_count(1)
                expect(panel.locator('[data-pb-book]')).to_have_count(0)
                install(payload)
                expect(panel.locator('[data-pb-book]')).to_have_count(9)
                page.evaluate("window.dispatchEvent(new Event('ev-auth-changed'))")
                expect(page.locator('#table .pb-add').first).to_be_enabled()
                # Card view exposes the same guarded add controls.
                page.locator('#header-view-select').select_option('mobile')
                page.evaluate('initializeCards(RES.data)')
                expect(page.locator('#card-container .pb-add')).to_have_count(4)
                expect(page.locator('#card-container .pb-add').nth(1)).to_be_disabled()
                page.locator('#card-container .pb-add').nth(3).click()
                expect(panel.locator('.pb-leg')).to_have_count(3)
                # Dismissal, refresh persistence, and account boundary cleanup.
                page.keyboard.press('Escape');expect(panel).to_be_hidden()
                page.reload();expect(launch.locator('.pb-count')).to_have_text('3')
                expect(page.locator('#data-status')).to_be_hidden()
                install(payload);launch.click()
                expect(reference).to_have_value('fd')
                page.keyboard.press('Escape')
                if width == 1280:
                    page.goto(f'http://localhost:{server.server_port}/outliers.html?sport=nhl&view=compact')
                    expect(launch).to_be_visible();expect(page.locator('#data-status')).to_be_hidden()
                    page.locator('.table-refresh-auto input').uncheck()
                    other=fixture()
                    for row in other['data']: row.update(prop='sog',handicap=2.5)
                    other['props']=['sog']
                    install(other);launch.click()
                    expect(panel.locator('.pb-leg')).to_have_count(3)
                    expect(page.locator('#table .pb-add').first).to_be_disabled()
                    expect(page.locator('#table .pb-add').nth(2)).to_be_disabled()
                    page.keyboard.press('Escape')
                page.evaluate("window.dispatchEvent(new Event('ev-auth-changed'))")
                expect(launch.locator('.pb-count')).to_have_text('3')
                page.evaluate("CURR_SESSION = {user:{id:'another-profile'}}; window.dispatchEvent(new Event('ev-auth-changed'))")
                expect(launch.locator('.pb-count')).to_have_text('0')
                assert not errors,errors
                page.close()
                print(f'PASS {width}px: selection, game conflicts, prices, fees interface, refresh, rebuild, palette, cards, footer, persistence and auth cleanup',flush=True)
            browser.close()
    finally:
        server.shutdown();server.server_close();thread.join()


if __name__=='__main__':main()
