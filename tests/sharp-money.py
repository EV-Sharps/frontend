"""Offline Sharp Money page tests with API interception; no production requests.

python tests/sharp-money.py [--frontend PATH] [--overlay PATH]
"""
import argparse
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import mkdtemp
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright, expect


NOW = datetime(2026, 10, 28, 18, tzinfo=timezone.utc)
START = (NOW + timedelta(hours=5)).isoformat()


def venue(book, support, probability=.12):
    opposite = support * (1 - probability) / probability
    return dict(book=book, supportStake=support, oppositeStake=round(opposite,6),
        weightedOdds=100 * (1 - probability) / probability, priceAdvantagePct=8,
        updated=(NOW-timedelta(seconds=40)).isoformat(),
        expiresAt=(NOW+timedelta(minutes=4)).isoformat(), levels=2)


def offer(book='fd', odds=800, support=300, probability=.12, venues=None):
    venues = venues or [venue('kal', support, probability)]
    return dict(book=book, odds=odds, url='https://example.com/selection',
        updated=(NOW-timedelta(seconds=45)).isoformat(), expiresAt=(NOW+timedelta(minutes=4)).isoformat(),
        supportStake=support, oppositeStake=support * (1-probability) / probability,
        weightedOdds=100*(1-probability)/probability, priceAdvantagePct=8, venues=venues,
        history=dict(firstSeen=(NOW-timedelta(minutes=4)).isoformat(),lastSeen=NOW.isoformat(),observations=3,
            firstOdds=750,firstSupportStake=125,points=[dict(at=(NOW-timedelta(minutes=offset)).isoformat(),
                odds=odds,supportStake=amount,priceAdvantagePct=8) for offset,amount in [(4,125),(2,225),(0,support)]]))


def sample():
    base=dict(id='nhl-ryan-over',sport='nhl',prop='atgs',game='tor @ sea',player='ryan winterton',
              side='over',line=.5,startsAt=START,offers=[
                  offer(venues=[venue('kal',200),venue('nv',100)]),offer('dk',900,75)])
    nfl=dict(base,id='nfl-receiver',sport='nfl',prop='attd',game='car @ gb',player='test receiver',offers=[
        offer('fd',200,250,.36),dict(offer('dk',250,150,.32),url='javascript:alert(1)')])
    mlb=dict(base,id='mlb-hitter',sport='mlb',prop='hr',game='mil @ tb',player='test hitter',offers=[
        offer('fd',400,200,.22),dict(offer('mgm',1000,1000),expiresAt=(NOW-timedelta(seconds=1)).isoformat()),
        offer('pn',2000,2000),offer('circa',2100,2000)])
    under=dict(base,id='nhl-ryan-under',side='under',offers=[offer('fd',-700,180,.9)])
    return dict(schemaVersion=1,generatedAt=NOW.isoformat(),expiresAt=(NOW+timedelta(minutes=5)).isoformat(),
        sports=['nhl','nfl','mlb'],coverage=[dict(sport=sport,status='current',rows=2 if sport=='nhl' else 1) for sport in ['nhl','nfl','mlb']],
        data=[base,nfl,mlb,under])


def depth_entry(book):
    sides=[]
    for side,p,odds,maker,opposite_odds,taker in [('over','0.12',733,'12',-733,'88'),('under','0.9',-900,'90',900,'10')]:
        order=dict(probability=p,odds=odds,stake_usd=maker,opposite_odds=opposite_odds,opposite_stake_usd=taker,payout_usd='100')
        if book!='px': order['contracts']=10000 if book=='nv' else 100
        if book=='px' and side=='over':
            order.update(probability='0.20',odds=400,stake_usd='20',opposite_odds=-400,opposite_stake_usd='80')
        sides.append(dict(side=side,label=side,outcome_id=side,orders=[order],truncated=False))
    return dict(schema_version=1,market_id='fixture',event_id='fixture',sides=sides,
        starts_at=START,updated=(NOW-timedelta(seconds=20)).isoformat(),expires_at=(NOW+timedelta(minutes=3)).isoformat())


def assert_layout(page, width):
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), width
    for selector in ['.sm-filters', '#picks-table-wrap', '.sm-opportunity:visible', '#selection-panel:visible', '.sm-ladder:visible']:
        for element in page.locator(selector).all():
            box=element.bounding_box()
            assert box and box['x'] >= -1 and box['x']+box['width'] <= width+1, (selector,box)
            assert element.evaluate('el=>el.scrollWidth <= el.clientWidth+1'), selector
    if width<=900 and page.locator('#selection-panel').is_visible():
        assert page.locator('#selection-panel').evaluate('el=>getComputedStyle(el).maxHeight==="none" && el.scrollHeight<=el.clientHeight+1')


def assert_desktop_detail_scroll(page):
    original=page.viewport_size
    page.set_viewport_size(dict(width=1440,height=700))
    panel=page.locator('#selection-panel')
    assert panel.evaluate('el=>el.clientHeight<=664 && el.scrollHeight>el.clientHeight'), 'Long desktop detail must scroll within its viewport cap'
    page.evaluate('window.scrollTo(0,document.getElementById("picks-table-wrap").getBoundingClientRect().top+scrollY)')
    panel.evaluate('el=>el.scrollTop=el.scrollHeight')
    panel_box=panel.bounding_box();tail=panel.locator('.sm-detail > .sm-detail-footnote').bounding_box()
    assert tail['y']>=panel_box['y'] and tail['y']+tail['height']<=panel_box['y']+panel_box['height']+1
    assert panel_box['y']>=-1 and panel_box['y']+panel_box['height']<=701, panel_box
    panel.evaluate('el=>el.scrollTop=0')
    page.set_viewport_size(original);page.evaluate('window.scrollTo(0,0)')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--frontend',type=Path,default=Path(__file__).resolve().parents[1])
    parser.add_argument('--overlay',type=Path)
    args=parser.parse_args(); frontend=args.frontend.resolve(); overlay=args.overlay.resolve() if args.overlay else None
    artifacts=Path(mkdtemp(prefix='sharp-money-browser-'))
    state=dict(payload=sample(),status=200,fail=False,requests=[],depth=[],depth_status=200)
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True,args=['--disable-logging',f'--log-file={artifacts / "chromium.log"}'])
        def intercept(route):
            url=urlsplit(route.request.url);state['requests'].append(route.request.url)
            if url.path=='/api/sharp-money':
                if state['fail']: route.abort('failed')
                else: route.fulfill(status=state['status'],json=state['payload'])
            elif url.path in ['/api/atgs-depth','/api/attd-depth','/api/homers-depth']:
                query={key:values[0] for key,values in parse_qs(url.query).items()};state['depth'].append((url.path,query))
                sport={'/api/atgs-depth':'nhl','/api/attd-depth':'nfl','/api/homers-depth':'mlb'}[url.path]
                route.fulfill(status=state['depth_status'],json=dict(schemaVersion=1,sport=sport,book=query['book'],game=query['game'],player=query['player'],start=query['start'],entry=depth_entry(query['book'])))
            elif url.hostname=='cdn.jsdelivr.net':
                route.fulfill(content_type='application/javascript',body='''window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:{access_token:'test-token'}}}),onAuthStateChange:fn=>{window.authChanged=fn;return {}}}})};''')
            elif url.hostname in ['ev-sharps.test','127.0.0.1']:
                path=url.path.lstrip('/') or 'sharp-money.html'
                staged=overlay/path if overlay else None; asset=staged if staged and staged.is_file() else frontend/path
                route.fulfill(path=asset) if asset.is_file() else route.fulfill(status=404,body='')
            else: route.fulfill(status=404,body='')
        page=browser.new_page(viewport=dict(width=1440,height=1050)); errors=[]
        page.on('pageerror',lambda error:errors.append(str(error)));page.route('**/*',intercept);page.clock.install(time=NOW)
        page.goto('https://ev-sharps.test/sharp-money.html')
        expect(page.locator('.rec-pick')).to_have_count(4)
        first=page.locator('.rec-pick').first
        assert first.get_attribute('data-book')=='fd', 'Filter support before choosing the best payout'
        assert '$300' in first.locator('.sm-support').inner_text()
        expect(first.locator('.sm-outcome')).to_have_text('Over 0.5 · Goal')
        expect(first.locator('.sm-pool-total strong')).to_have_text('$2,200')
        expect(first.locator('.sm-pool-total span')).to_have_text('Under depth')
        expect(first.locator('.sm-pool[data-book=kal] strong')).to_have_text('$1,466')
        expect(first.locator('.sm-pool[data-book=nv] strong')).to_have_text('$733')
        expect(first.locator('.sm-pool[data-book=px] strong')).to_have_text('—')
        expect(first.locator('.sm-pool[data-book=kal] small')).to_have_text('-733 avg')
        assert '+8.0%' in first.locator('.sm-advantage').inner_text()
        assert page.locator('#book-filter option[value=pn], #book-filter option[value=circa]').count()==0
        assert page.locator('a[href^="javascript:"]').count()==0
        assert page.locator('.rec-pick').filter(has_text='test hitter').get_attribute('data-book')=='fd'
        page.locator('#page-picker-btn').click()
        assert page.locator('.pp-tab.active').get_attribute('data-key')=='other'
        assert 'Sharp Money' in page.locator('.pp-page-btn.current-page.pp-sharp').inner_text()
        page.locator('#page-picker-btn').click()
        expect(first.locator('.sm-select')).to_have_attribute('aria-pressed','true')
        expect(page.locator('#sm-detail-title')).to_have_text('Ryan Winterton')
        expect(page.locator('.sm-featured-price strong')).to_have_text('+800')
        expect(page.locator('.sm-ladder .sm-level')).to_have_count(1)
        level=page.locator('.sm-ladder .sm-level[data-price="-733"]')
        expect(level.locator('.sm-level-size')).to_have_text('$176')
        expect(page.locator('.sm-depth-summary > strong')).to_have_text('$176')
        for book in ('kal', 'nv'):
            expect(level.locator(f'.sm-level-amount[data-book={book}]')).to_have_text('$88')
        expect(level.locator('.sm-level-amount[data-book=px]')).to_have_text('—')
        assert set(level.locator('.sm-level-segment').evaluate_all('(els)=>els.map(el=>el.dataset.book)'))=={'nv','kal'}
        for segment in level.locator('.sm-level-segment').all():
            assert segment.get_attribute('title').endswith(': $88')
            assert abs(segment.bounding_box()['width']/level.locator('.sm-level-bar').bounding_box()['width']-.5)<.01
        assert len(set(level.locator('.sm-level-segment').evaluate_all('(els)=>els.map(el=>getComputedStyle(el).backgroundColor)')))==2
        page.locator('details[data-section="history"] summary').click()
        expect(page.locator('.sm-history-chart').first).to_be_visible()
        assert 'all-exchange captures' in page.locator('.sm-history-caption').first.inner_text()
        assert {q['book'] for _,q in state['depth']}=={'kal','nv'}
        page.locator('[data-depth-book=kal]').first.click()
        expect(page.locator('#novig-depth-dialog')).to_be_visible()
        expect(page.locator('#novig-depth-dialog .nv-depth-books')).to_be_visible()
        assert state['depth'][-1][0]=='/api/atgs-depth'
        page.locator('#novig-depth-dialog .nv-depth-close').click()
        assert_desktop_detail_scroll(page)
        assert_layout(page,1440)
        page.screenshot(path=str(artifacts/'desktop.png'),full_page=True)

        # PX contributes a distinct price, and a larger supporting stake can have less depth.
        state['payload']=sample()
        state['payload']['data'][3]['offers']=[offer('fd',-700,350,.9)]
        state['payload']['data'][0]['offers'][0]['venues'].append(dict(venue('px',20,.2), levels=1))
        page.evaluate('refreshSharpMoney()')
        expect(first.locator('.sm-pool[data-book=px] strong')).to_have_text('$80')
        expect(first.locator('.sm-pool-total strong')).to_have_text('$2,280')
        expect(page.locator('.sm-ladder .sm-level')).to_have_count(2)
        expect(page.locator('.sm-ladder .sm-level').first).to_have_attribute('data-price','-400')
        expect(page.locator('.sm-level[data-price="-400"] .sm-level-amount[data-book=px]')).to_have_text('$80')
        expect(page.locator('.sm-level-totals .sm-level-amount[data-book=px]')).to_have_text('$80')
        expect(page.locator('.sm-depth-summary > strong')).to_have_text('$256')
        expect(page.locator('#sm-depth-levels')).to_contain_text('card snapshot showed $2,280')
        page.wait_for_function("Array.from(document.querySelectorAll('.sm-pool img')).every(img => img.complete && img.naturalWidth)")
        page.screenshot(path=str(artifacts/'all-exchanges.png'),full_page=True)
        page.select_option('#sort-filter','support')
        expect(first.locator('.sm-outcome')).to_contain_text('Under 0.5')
        page.select_option('#sort-filter','depth')
        expect(first.locator('.sm-outcome')).to_contain_text('Over 0.5')
        state['payload']=sample();page.evaluate('refreshSharpMoney()')

        # The single detail pane follows keyboard selection and survives refreshed offers for the same outcome.
        receiver=page.locator('.rec-pick').filter(has_text='Test Receiver')
        receiver.locator('.sm-select').focus();receiver.locator('.sm-select').press('Enter')
        expect(page.locator('#sm-detail-title')).to_have_text('Test Receiver')
        selected_key=receiver.get_attribute('data-key')
        expect(page.locator('.rec-pick.is-selected')).to_have_count(1)
        expect(page.locator('#selection-panel')).to_have_count(1)
        page.locator('#selection-content [data-depth-book="kal"]').focus()
        state['payload']=deepcopy(sample());state['payload']['data'][1]['offers'][0]['odds']=300
        page.evaluate('refreshSharpMoney()')
        expect(page.locator('.sm-featured-price strong')).to_have_text('+300')
        assert page.locator('.rec-pick.is-selected').get_attribute('data-key')==selected_key
        expect(page.locator('#sm-detail-title')).to_have_text('Test Receiver')
        expect(page.locator('#selection-content [data-depth-book="kal"]')).to_be_focused()
        state['payload']['data']=[row for row in state['payload']['data'] if row['sport']!='nfl']
        page.evaluate('refreshSharpMoney()')
        expect(page.locator('#sm-detail-title')).to_have_text('Ryan Winterton')
        assert selected_key != page.locator('.rec-pick.is-selected').get_attribute('data-key')
        assert 'Test Receiver' not in page.locator('#selection-content').inner_text()
        state['payload']=dict(sample(),data=[]);page.evaluate('refreshSharpMoney()')
        expect(page.locator('#selection-panel')).to_be_hidden()
        expect(page.locator('#selection-content')).to_be_empty()
        expect(page.locator('.sm-ladder')).to_have_count(0)
        state['payload']=sample();page.evaluate('refreshSharpMoney()')
        expect(page.locator('.rec-pick')).to_have_count(4)
        under=page.locator('.rec-pick').filter(has_text='No goal')
        under.locator('.sm-select').click();under_key=under.get_attribute('data-key')
        expect(under.locator('.sm-pool-total span')).to_have_text('Over depth')
        expect(page.locator('#sm-depth-title')).to_have_text('Over depth by price')
        expect(page.locator('.sm-ladder .sm-level[data-price="+900"] .sm-level-size')).to_have_text('$10')
        page.select_option('#side-filter','under')
        expect(page.locator('.rec-pick')).to_have_count(1)
        expect(page.locator('#depth-label')).to_have_text('Min. Over depth ($)')
        page.select_option('#side-filter','over')
        expect(page.locator('.rec-pick')).to_have_count(3)
        page.locator('#depth-filter').fill('1000')
        expect(page.locator('.rec-pick')).to_have_count(1)
        page.locator('#depth-filter').fill('')
        page.select_option('#side-filter','')
        under.locator('.sm-select').click()
        page.select_option('#sport-filter','nhl');expect(page.locator('.rec-pick')).to_have_count(2)
        assert page.locator('.rec-pick.is-selected').get_attribute('data-key')==under_key
        page.select_option('#book-filter','dk');expect(page.locator('.rec-pick')).to_have_count(0)
        expect(page.locator('#selection-panel')).to_be_hidden();expect(page.locator('#selection-content')).to_be_empty()
        page.select_option('#support-preset','custom');page.locator('#support-custom').fill('50')
        expect(page.locator('.rec-pick')).to_have_count(1)
        expect(page.locator('.sm-book').first).to_have_text('DraftKings')
        expect(page.locator('.sm-odds').first).to_have_text('+900')
        expect(page.locator('.sm-featured-price strong')).to_have_text('+900')
        page.select_option('#book-filter','fd');page.select_option('#support-preset','100')
        page.locator('.sm-advanced summary').click()
        page.select_option('#exchange-filter','nv');expect(page.locator('.rec-pick')).to_have_count(1)
        expect(first.locator('.sm-pool-total strong')).to_have_text('$733')
        expect(first.locator('.sm-pool[data-book=kal] strong')).to_have_text('—')
        expect(page.locator('.sm-depth-summary > strong')).to_have_text('$88')
        assert '$100' in page.locator('.sm-support').first.inner_text()
        page.select_option('#support-preset','250');expect(page.locator('.rec-pick')).to_have_count(0)
        page.select_option('#support-preset','100');page.select_option('#exchange-filter','')
        page.locator('#advantage-filter').fill('9');expect(page.locator('.rec-pick')).to_have_count(0)
        page.locator('#advantage-filter').fill('0');page.locator('#search-filter').fill('winterton')
        expect(page.locator('.rec-pick')).to_have_count(2)
        page.locator('#search-filter').fill('missing');expect(page.locator('.rec-pick')).to_have_count(0)
        page.locator('#search-filter').fill('')
        page.select_option('#sport-filter','');page.select_option('#book-filter','')
        page.locator('.sm-advanced summary').click()
        for width in [390,320]:
            page.set_viewport_size(dict(width=width,height=1000))
            if page.locator('#back-to-list').is_visible():page.locator('#back-to-list').click()
            expect(page.locator('.rec-pick')).to_have_count(4)
            expect(page.locator('.sm-list-pane')).to_be_visible()
            expect(page.locator('#selection-panel')).to_be_hidden()
            assert_layout(page,width)
            page.screenshot(path=str(artifacts/f'mobile-list-{width}.png'),full_page=True)
            first.locator('.sm-select').focus();first.locator('.sm-select').press('Enter')
            expect(page.locator('#selection-panel')).to_be_visible()
            expect(page.locator('.sm-list-pane')).to_be_hidden()
            expect(page.locator('#sm-detail-title')).to_be_focused()
            expect(page.locator('.sm-ladder .sm-level[data-price="-733"]')).to_have_count(1)
            assert_layout(page,width)
            page.screenshot(path=str(artifacts/f'mobile-detail-{width}.png'),full_page=True)
            page.locator('#back-to-list').click()
            expect(page.locator('.rec-pick.is-selected .sm-select')).to_be_focused()
        page.set_viewport_size(dict(width=1440,height=1050))
        # Reject duplicate rows, injection, stale venues and future observations.
        validation=page.evaluate('''payload=>{const now=Date.now(), row=payload.data[0];
          const duplicate=structuredClone(payload);duplicate.data.push(structuredClone(row));
          const staleVenue=structuredClone(row.offers[0]);staleVenue.venues[0].expiresAt=new Date(now-1).toISOString();
          const future=structuredClone(row.offers[0]);future.updated=new Date(now+1000).toISOString();
          return {duplicates:SharpMoney.selectRows(duplicate).length, staleSupport:SharpMoney.metricForOffer(row,staleVenue).supportStake, future:SharpMoney.metricForOffer(row,future), safe:SharpMoney.safeLink('javascript:alert(1)')};}''',sample())
        assert validation==dict(duplicates=4,staleSupport=100,future=None,safe=None)
        injected=sample();injected['data'][0]['player']='<img src=x onerror=alert(1)>'
        state['payload']=injected;page.evaluate('refreshSharpMoney()')
        expect(page.locator('.sm-player').first).to_contain_text('<Img')
        assert page.locator('#picks [onerror], #picks img[src=x]').count()==0
        state['payload']=sample();page.evaluate('refreshSharpMoney()')
        expect(page.locator('.rec-pick')).to_have_count(4)
        # On sign-out all saved private data is removed before the next response.
        state['status']=401;page.evaluate("window.authChanged('SIGNED_OUT',null)")
        expect(page.locator('.rec-pick')).to_have_count(0);expect(page.locator('#access-panel')).to_be_visible()
        expect(page.locator('#selection-content')).to_be_empty()
        state['status']=403;page.evaluate("window.authChanged('SIGNED_IN',{access_token:'analyst'})")
        expect(page.locator('#access-panel')).to_be_visible()
        state['status']=200;page.evaluate("window.authChanged('SIGNED_IN',{access_token:'sharp'})")
        expect(page.locator('.rec-pick')).to_have_count(4)
        # A still-visible page hides prices as the saved snapshot expires.
        page.clock.fast_forward(301000);expect(page.locator('.rec-pick')).to_have_count(0)
        expect(page.locator('#freshness-status')).to_be_visible()
        expect(page.locator('#selection-content')).to_be_empty()
        assert not errors,errors
        # Local failures stay local; the paused production service is never a fallback.
        state['fail']=True;state['requests']=[]
        local=browser.new_page();local.route('**/*',intercept);local.clock.install(time=NOW)
        local.goto('http://127.0.0.1:8765/sharp-money.html?sport=mlb')
        expect(local.locator('#request-status')).to_contain_text('API is available')
        assert any(url.startswith('http://localhost:5001/api/sharp-money') for url in state['requests'])
        assert not any('railway.app' in url for url in state['requests'])
        local.locator('#page-picker-btn').click()
        assert local.locator('.pp-tab.active').get_attribute('data-key')=='mlb'
        state['fail']=False;state['payload']=dict(sample(),demo=True);state['requests']=[]
        local.goto('http://127.0.0.1:8765/sharp-money.html?api=http://127.0.0.1:5051')
        expect(local.locator('.rec-pick')).to_have_count(4)
        expect(local.locator('#demo-status')).to_contain_text('synthetic prices, not betting offers')
        assert any(url.startswith('http://127.0.0.1:5051/api/sharp-money') for url in state['requests'])
        assert not any('railway.app' in url for url in state['requests'])
        assert local.locator('#picks a, #picks [data-depth-book]').count()==0
        assert local.locator('#selection-content a, #selection-content [data-depth-book]').count()==0
        expect(local.locator('.sm-support-bars')).to_be_visible()
        assert not any('/api/atgs-depth' in url or '/api/attd-depth' in url or '/api/homers-depth' in url for url in state['requests'])
        # Failed current depth retains clearly labeled snapshot bars and supports an explicit retry.
        state['payload']=sample();state['depth_status']=503
        local.goto('http://127.0.0.1:8765/sharp-money.html')
        expect(local.locator('#sm-depth-status')).to_contain_text('Showing depth from the published snapshot')
        expect(local.locator('.sm-support-bars')).to_be_visible()
        expect(local.locator('#sm-depth-retry')).to_be_visible()
        state['depth_status']=200;local.locator('#sm-depth-retry').click()
        expect(local.locator('.sm-ladder .sm-level[data-price="-733"] .sm-level-size')).to_have_text('$176')
        expect(local.locator('#sm-depth-retry')).to_be_hidden()
        expect(local.locator('.sm-support-bars')).to_have_count(0)
        local.close()
        state['requests']=[]
        page.clock.set_fixed_time(NOW)
        page.goto('https://ev-sharps.test/sharp-money.html?api=http://127.0.0.1:5051')
        expect(page.locator('.rec-pick')).to_have_count(4)
        assert not any(url.startswith('http://127.0.0.1:5051') for url in state['requests'])
        browser.close()
    print('Sharp Money browser tests passed; artifacts:',artifacts)


if __name__=='__main__':main()
