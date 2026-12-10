"""Offline browser checks against API-engine fixtures. All network requests intercepted."""
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
import json
import os

from playwright.sync_api import sync_playwright, expect

HERE = Path(__file__).resolve().parent
SITE = Path(os.environ.get('MAKER_SITE', HERE.parent))
FALLBACK = Path(os.environ.get('MAKER_FALLBACK', SITE))
FIXTURE = json.loads(Path(os.environ['MAKER_FIXTURE_PATH']).read_text())
OUTPUT = Path(os.environ.get('MAKER_SCREENSHOTS', HERE / 'screenshots'))
OUTPUT.mkdir(parents=True, exist_ok=True)

def fresh(value, delta):
    if isinstance(value, dict):
        return {key: fresh(item, delta) for key, item in value.items()}
    if isinstance(value, list):
        return [fresh(item, delta) for item in value]
    if isinstance(value, str) and len(value) > 20 and value.endswith('Z') and value[4:5] == '-':
        try:
            return (datetime.fromisoformat(value.replace('Z', '+00:00')) + delta).isoformat().replace('+00:00', 'Z')
        except ValueError:
            pass
    return value

def check(browser, width):
    page = browser.new_page(viewport={'width': width, 'height': 1050})
    errors, requests, held = [], [], []
    state = {'status': 200, 'hold': False, 'expired': False, 'no_depth': False, 'no_history': False, 'empty': False}
    page.on('pageerror', lambda error: errors.append(str(error)))

    def payload(action):
        delta = datetime.now(timezone.utc) - datetime.fromisoformat(FIXTURE[action]['as_of'].replace('Z', '+00:00'))
        data = fresh(deepcopy(FIXTURE[action]), delta)
        if action == 'scan' and state['empty']:
            data.update(rows=[], total=0, next_offset=None)
        if action == 'detail':
            if state['expired']:
                data['row']['valid_until'] = '2000-01-01T00:00:00Z'
            if state['no_depth']:
                data['depth'] = {'status': 'unavailable', 'sources': []}
            if state['no_history']:
                data['history'] = {'status': 'unavailable', 'sides': []}
        return data

    def intercept(route):
        url = urlsplit(route.request.url)
        if '/api/market-making/' in url.path:
            action = url.path.rsplit('/', 1)[-1]
            requests.append((action, parse_qs(url.query), route.request.headers.get('authorization')))
            if action == 'detail' and state['hold']:
                held.append(route)
                return
            route.fulfill(status=state['status'], json=payload(action) if state['status'] == 200 else {'error': 'Fixture access denied'})
        elif url.hostname == 'cdn.jsdelivr.net':
            route.fulfill(content_type='application/javascript', body='''
              window.supabase = {createClient: () => ({auth: {
                getSession: async () => ({data: {session: {access_token: 'fixture-token', user: {id: 'test-owner'}}}}),
                onAuthStateChange: fn => {window.makerTestAuth = fn; return {};}
              }})};''')
        elif url.hostname == 'maker-preview.test':
            name = url.path.lstrip('/')
            path = SITE / name if (SITE / name).is_file() else FALLBACK / name
            if '..' not in name and path.is_file():
                if path.suffix in ('.mjs', '.js'):
                    route.fulfill(body=path.read_text(encoding='utf-8'), content_type='application/javascript')
                else:
                    route.fulfill(path=str(path))
            else:
                route.fulfill(status=404, body='')
        else:
            route.fulfill(status=404, body='')

    page.route('**/*', intercept)
    page.goto('https://maker-preview.test/market-making.html')
    expect(page.locator('#scan-rows [data-open]')).to_have_count(1)
    assert requests[-1][2] == 'Bearer fixture-token'
    assert requests[-1][0] == 'scan', 'no eager depth fetch for every row'
    assert page.locator('#page-picker-btn').count() == 1
    expect(page.locator('#save-draft')).to_be_disabled()
    page.locator('[data-open]').click()
    expect(page.locator('#market-detail')).to_be_visible()
    expect(page.locator('#depth-ladders .maker-ladder')).to_have_count(2)
    expect(page.locator('#history-chart svg')).to_have_count(1)
    expect(page.locator('#save-draft')).to_be_disabled()
    page.locator('#fee').fill('0.25')
    expect(page.locator('#save-draft')).to_be_enabled()
    expect(page.locator('.maker-quote')).to_have_count(2)
    page.locator('#save-draft').click()
    expect(page.locator('#drafts .maker-draft')).to_have_count(1)
    expect(page.locator('#save-status')).to_contain_text('No order was submitted')
    assert page.evaluate("Object.keys(localStorage).some(key => key === 'ev-maker-paper-v1:test-owner')")
    page.locator('#history-side').select_option('1')
    expect(page.locator('#history-chart svg')).to_have_attribute('aria-label', 'Recorded implied probabilities for NY 1.5')
    page.locator('#payout').fill('0')
    expect(page.locator('#save-draft')).to_be_disabled()
    page.locator('#payout').fill('100')
    expect(page.locator('#save-draft')).to_be_enabled()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'Horizontal overflow at {width}'
    assert page.evaluate("getComputedStyle(document.querySelector('main')).display === 'block'")
    assert page.evaluate("getComputedStyle(document.body).overflowY === 'visible'")
    page.evaluate("document.querySelector('.maker-badge').textContent = 'Preview · test data'")
    page.evaluate('window.scrollTo(0, 0)')
    page.screenshot(path=str(OUTPUT / f'market-making-{width}.png'), full_page=True)

    # Filter edits clear quotes immediately; refresh uses the new selection.
    page.locator('#references').fill('pn+circa;2+1')
    expect(page.locator('#save-draft')).to_be_disabled()
    expect(page.locator('#scan-rows [data-open]')).to_have_count(0)
    page.locator('#maker-filters button[type=submit]').click()
    expect(page.locator('#scan-rows [data-open]')).to_have_count(1)
    assert requests[-1][1]['references'] == ['pn+circa;2+1']

    # Missing data remains missing; expired detail cannot save a paper quote.
    state['no_depth'] = state['no_history'] = True
    page.locator('[data-open]').click()
    expect(page.locator('#depth-status')).to_contain_text('unavailable')
    expect(page.locator('#history-chart svg')).to_have_count(0)
    expect(page.locator('#save-draft')).to_be_disabled()
    state['no_depth'] = state['no_history'] = False
    state['expired'] = True
    page.locator('#refresh-detail').click()
    expect(page.locator('#quote-status')).to_contain_text('expired')
    expect(page.locator('#save-draft')).to_be_disabled()
    state['expired'] = False

    # Out-of-order detail cannot restore sensitive data after sign-out.
    state['hold'] = True
    page.locator('#refresh-detail').click()
    page.wait_for_timeout(100)
    assert held
    page.evaluate("window.makerTestAuth('SIGNED_OUT', null)")
    expect(page.locator('#maker-workspace')).to_be_hidden()
    try:
        held.pop().fulfill(json=payload('detail'))
    except Exception:
        pass  # An aborted transport may already be closed.
    page.wait_for_timeout(100)
    expect(page.locator('#market-detail')).to_be_hidden()
    expect(page.locator('#drafts .maker-draft')).to_have_count(0)
    expect(page.locator('#save-draft')).to_be_disabled()
    state['hold'] = False

    # Analyst denial and a different Sharp account cannot reveal stored drafts.
    state['status'] = 403
    page.evaluate("window.makerTestAuth('SIGNED_IN', {access_token:'analyst', user:{id:'test-owner'}})")
    expect(page.locator('#access-title')).to_have_text('Market Making is included with Sharp')
    expect(page.locator('#maker-workspace')).to_be_hidden()
    state['status'] = 200
    page.evaluate("window.makerTestAuth('SIGNED_IN', {access_token:'second', user:{id:'second-owner'}})")
    expect(page.locator('#maker-workspace')).to_be_visible()
    expect(page.locator('#drafts .maker-draft')).to_have_count(0)
    expect(page.locator('#fee')).to_have_value('')
    state['empty'] = True
    page.locator('#refresh').click()
    expect(page.locator('#scan-rows')).to_contain_text('No fresh markets')
    assert not errors, errors
    page.close()
    print(f'PASS {width}px: scanner, depth, chart, calculator, drafts, filters, freshness, auth and stale-response checks')

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    try:
        for width in (1440, 390, 320):
            check(browser, width)
    finally:
        browser.close()
