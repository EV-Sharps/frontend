"""Offline expired-session recovery on the real ATGS table, desktop and mobile."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


AUTH = """(() => {
    const user = {id:'auth-browser-fixture',email:'fixture@example.test',identities:[]};
    const profile = {id:user.id,tier:'sharp',metadata:{}};
    const makeSession = (token, expires = Date.now()/1000+3600) => ({user,access_token:token,expires_at:expires});
    window.fixtureAuth = {session:makeSession('fixture-1'),refreshes:0,fail:false,visible:true,callbacks:[]};
    fixtureAuth.emit = (event, session) => {
        fixtureAuth.session=session;
        fixtureAuth.callbacks.forEach(fn=>fn(event,session));
    };
    fixtureAuth.renew = () => {
        const token='fixture-'+(++fixtureAuth.refreshes+1);
        fixtureAuth.emit('TOKEN_REFRESHED',makeSession(token));
        return token;
    };
    fixtureAuth.visibility = visible => {
        fixtureAuth.visible=visible; document.dispatchEvent(new Event('visibilitychange'));
    };
    Object.defineProperty(document,'visibilityState',{get:()=>fixtureAuth.visible?'visible':'hidden'});
    Object.defineProperty(document,'hidden',{get:()=>!fixtureAuth.visible});
    document.hasFocus = () => fixtureAuth.visible;
    window.EventSource=undefined;
    window.supabase={createClient:()=>({
        auth:{
            getSession:async()=>fixtureAuth.fail ? {data:{session:null},error:{message:'Offline fixture'}} : {data:{session:fixtureAuth.session}},
            refreshSession:async()=>{fixtureAuth.renew();return {data:{session:fixtureAuth.session}};},
            onAuthStateChange:fn=>{fixtureAuth.callbacks.push(fn);return {data:{subscription:{unsubscribe(){}}}};}
        },
        from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:profile,error:null})})}),
                  update:()=>({eq:async()=>({error:null})})})
    })};
})();"""


def payload(member, token):
    row = dict(player='fixture scorer', team='tor', opp='bos', game='tor @ bos', sport='nhl',
               prop='atgs', handicap='0.5', under=False, ouIdx=0, pos='C', links={}, logs=[], hitRates={},
               bookOdds={'pn':'200/-240','fd':'250/-290','dk':'240/-280'})
    return dict(data=[row] if member else [], games=['tor @ bos'], props=['atgs'], updated={}, times={},
                fixture_member=member, fixture_token=token)


def check(browser, base, width):
    page=browser.new_page(viewport={'width':width,'height':900})
    page.set_default_timeout(12000)
    errors=[]
    page.on('pageerror',lambda error:errors.append(str(error)))
    page.add_init_script(AUTH)
    page.route('https://**/*',lambda route:route.fulfill(body='',content_type='application/javascript'))
    state={'requests':[],'hold':False,'pending':[],'reject':None}

    def respond(route):
        if '/api/atgs' not in route.request.url:
            route.fulfill(json={});return
        token=route.request.headers.get('authorization','').partition(' ')[2]
        state['requests'].append(token)
        if state['hold']:
            state['pending'].append(route);return
        if token and token==state['reject']:
            route.fulfill(status=401,json={'error':'Expired access token'});return
        route.fulfill(json=payload(bool(token),token))

    page.route('**/api/**',respond)
    page.goto(base+'/atgs.html?devig=pn&book=fd&view='+('mobile' if width<600 else 'table'))
    page.wait_for_function("typeof RES !== 'undefined' && RES?.fixture_token === 'fixture-1'")
    page.wait_for_function("typeof TABLE !== 'undefined' && !!TABLE")
    expect(page.locator('#data-status')).to_be_hidden()
    page.locator('.table-refresh-auto input').uncheck()
    preferences=page.evaluate('({book:BOOK,devig:DEVIG,method:METHOD})')

    # Simulate a sleeping tab whose persisted session has expired; the API would
    # normally serve free data if the page sent the old bearer again.
    page.evaluate("fixtureAuth.visibility(false); fixtureAuth.session.expires_at=Date.now()/1000-120;")
    before=len(state['requests'])
    page.evaluate('fixtureAuth.visibility(true)')
    page.wait_for_function("RES?.fixture_token === 'fixture-2'")
    assert state['requests'][before:]==['fixture-2'],state['requests']
    expect(page.locator('.table-refresh-auto input')).not_to_be_checked()
    assert page.evaluate('({book:BOOK,devig:DEVIG,method:METHOD})')==preferences

    # A Supabase event while hidden is also reconciled when the paused tab returns.
    page.evaluate('fixtureAuth.visibility(false); fixtureAuth.renew()')
    page.wait_for_timeout(50)
    assert page.evaluate('RES.fixture_token')=='fixture-2'
    page.evaluate('fixtureAuth.visibility(true)')
    page.wait_for_function("RES?.fixture_token === 'fixture-3'")

    before=len(state['requests'])
    page.evaluate('fixtureAuth.fail=true')
    page.locator('.table-refresh-now').click()
    expect(page.locator('#data-status')).to_contain_text('refresh your sign-in')
    assert len(state['requests'])==before
    assert page.evaluate('RES.fixture_member') is True
    page.evaluate('fixtureAuth.fail=false')
    page.locator('#data-status button').click()
    expect(page.locator('#data-status')).to_be_hidden()

    state['reject']='fixture-3'
    before=len(state['requests'])
    page.locator('.table-refresh-now').click()
    page.wait_for_function("RES?.fixture_token === 'fixture-4'")
    assert state['requests'][before:]==['fixture-3','fixture-4'],state['requests']

    # A response started with old credentials may finish after token renewal.
    state['hold']=True
    page.locator('.table-refresh-now').click()
    page.wait_for_function("document.querySelector('.table-refresh-now').disabled")
    for _ in range(40):
        if state['pending']:break
        page.wait_for_timeout(25)
    assert len(state['pending'])==1
    page.evaluate('fixtureAuth.renew()')
    state['hold']=False
    state['pending'].pop().fulfill(json=payload(False,'stale-free-response'))
    page.wait_for_function("RES?.fixture_token === 'fixture-5'")
    assert page.evaluate('RES.fixture_member') is True
    assert page.evaluate('({book:BOOK,devig:DEVIG,method:METHOD})')==preferences

    # Real sign-out is honored immediately, rather than retaining paid data.
    page.evaluate("fixtureAuth.emit('SIGNED_OUT',null)")
    page.wait_for_function("RES?.fixture_member === false")
    assert page.evaluate('ACCESS_TOKEN')==''
    assert page.evaluate('CURR_SESSION') is None
    assert page.evaluate('localStorage.getItem("cached_profile")') is None
    assert not errors,errors
    page.close()
    print(f'PASS {width}px: tab resume, token events, paused refresh, offline retry, one 401 retry, stale response, sign-out and preserved filters.',flush=True)


server=ThreadingHTTPServer(('127.0.0.1',0),partial(Quiet,directory=str(ROOT)))
Thread(target=server.serve_forever,daemon=True).start()
try:
    with sync_playwright() as playwright:
        browser=playwright.chromium.launch(headless=True)
        for width in (1440,390):check(browser,f'http://localhost:{server.server_port}',width)
        browser.close()
finally:
    server.shutdown();server.server_close()
