"""Offline Ask AI checks; intercepts auth and API requests, without model spend."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit
import json
import tempfile
import base64

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


def check(browser, base, width, local=True):
    page = browser.new_page(viewport={'width': width, 'height': 900})
    errors, requests = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script("""
      window.supabase = { createClient: () => ({ auth: {
        getSession: async () => ({data: {session: {user: {id: 'owner'}, access_token: 'test-only'}}}),
        onAuthStateChange: callback => { window.testAuthChanged = callback; }
      }})};
    """)
    page.route('https://**/*', lambda route: route.fulfill(body='', content_type='application/javascript'))
    if not local:
        page.route('https://evsharps.com/**', lambda route: route.fulfill(path=str(ROOT / urlsplit(route.request.url).path.lstrip('/'))))
    availability = [200, {'available': True, 'daily_limit': 20}]
    page.route('**/api/assistant/status', lambda route: route.fulfill(status=availability[0], json=availability[1]))
    next_status = [200]
    hold_response, pending_routes = [True], []

    def reply(route):
        route.fulfill(json={
            'answer': 'Recorded profit is **+8u**.\n\n**SOG**\n'
                      '- **Brandt Clarke under 1.5 shots** — **+123 at NV**, estimated **+5.54% EV**.\n'
                      '- __Jonathan Lekkerimäki over 1.5 shots__ — +109 at NV.\n\n'
                      '### Assists\n1. **Miro Heiskanen under 0.5 assists** — +120 at HR.\n\n'
                      'A **two-line\nbold phrase** and `pn;1`.\n\n'
                      '| Player | Market | Side | Fair probability | Change |\n'
                      '|---|---|---|---:|---:|\n'
                      '| Jake Oettinger | Saves | Over 20.5 | 51.15% → 47.75% | −3.39 pp |\n'
                      '| Test <img src=x onerror="window.injected=true"> | Points | Over 0.5 | 31.84% → 34.42% | +2.58 pp |\n\n'
                      '<img src=x onerror="window.injected=true"> [Unsafe](javascript:alert(1))',
            'remaining_today': 19,
            'sources': [{'label': 'NHL records', 'url': 'https://evsharps.com/cheat?sport=nhl', 'updated': '2026-12-03T12:00:00Z'},
                        {'label': 'NHL quotes', 'url': 'https://evsharps.com/nhl', 'updated': {'circa': '2026-12-06T00:54:30Z', 'pn': '2026-12-06T00:54:45Z'}},
                        {'label': 'Unsafe', 'url': 'javascript:alert(1)'},
                        {'label': 'External', 'url': 'https://untrusted.example/path'}],
        })

    def answer(route):
        requests.append(route.request.post_data_json)
        if next_status[0] != 200:
            return route.fulfill(status=next_status[0], json={'error': 'The AI service is at its usage limit. Please try again later.'})
        if hold_response[0]:
            pending_routes.append(route)
        else:
            reply(route)

    page.route('**/api/assistant/chat', answer)
    page.goto(base + '/assistant.html')
    expect(page.locator('#assistant-send')).to_be_enabled()
    guide = page.locator('#assistant-connector-setup')
    guide.locator('summary').click()
    page.evaluate("Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => window.copied = value } })")
    for provider in ['Claude', 'ChatGPT', 'Claude']:
        toggle = guide.get_by_role('button', name=provider, exact=True)
        toggle.click()
        expect(toggle).to_have_attribute('aria-pressed', 'true')
        expect(guide.get_by_role('note').filter(has_text='Watch for fake apps')).to_be_visible()
        expect(guide.locator('.assistant-connector-steps:visible')).to_have_count(1)
        expect(guide.locator('#assistant-claude-client-id')).to_be_visible(visible=provider == 'Claude')
        expect(guide.locator('#assistant-connector-copy-status')).to_be_empty()
        guide.get_by_role('button', name=f'Copy {provider} server URL').click()
        assert page.evaluate('window.copied') == 'https://api-production-3a3b.up.railway.app/mcp'
        expect(guide.locator('#assistant-connector-copy-status')).to_contain_text(provider)
        assert guide.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
    guide.locator('summary').click()
    expect(page.locator('#assistant-allowance')).to_have_text('20 questions per day')
    assert page.evaluate("PAGE_SECTIONS.flatMap(section => section.pages).find(page => page.value === 'assistant').tier") == ('free' if local else 'sharp')
    assert page.evaluate("getComputedStyle(document.documentElement).overflowY === 'auto'")
    expect(page.locator('#assistant-preset-total')).to_have_text('265 shortcuts')
    expect(page.locator('[data-question]')).to_have_count(8)
    method_select = page.locator('#assistant-preset-method')
    expect(method_select).to_have_value('worst')
    assert 'and the worst devig method' in page.locator('[data-preset-id="nhl-atgs-circa"]').get_attribute('data-question')
    assert page.locator('script[src^="assistant.js?v="]').count() == 1
    assert page.locator('link[href^="assistant.css?v="]').count() == 1
    page.screenshot(path=str(Path(tempfile.gettempdir()) / f'evsharps-assistant-initial-{width}.png'), full_page=True)

    page.locator('#assistant-preset-sport').select_option('nfl')
    expect(page.locator('[data-question]')).to_have_count(50)
    expect(method_select).to_be_visible()
    expect(page.locator('[data-preset-id="nfl-attd-pn"]')).to_be_visible()
    assert 'Only over 0.5 touchdowns' in page.locator('[data-preset-id="nfl-attd-pn"]').get_attribute('data-question')
    page.locator('#assistant-preset-sport').select_option('all')
    page.locator('[data-topic="all"]').click()
    expect(page.locator('[data-question]')).to_have_count(265)
    history_question = page.locator('[data-preset-id="nhl-results-profit"]').get_attribute('data-question')
    recommendation_question = page.locator('[data-preset-id="recommendations-all"]').get_attribute('data-question')
    for value, label in [('worst', 'Worst'), ('probit', 'Probit'), ('mult', 'Multiplicative'), ('add', 'Additive'), ('power', 'Power')]:
        method_select.select_option(value)
        for preset_id in ['nhl-atgs-circa', 'nhl-sog-pn', 'nba-pts-circa', 'nfl-attd-pn', 'mlb-k-pn', 'wnba-pts-pn', 'ncaaf-rush_yd-pn', 'ncaab-pts-pn', 'soccer-shots-pn', 'cup-sot-pn', 'nba-pts-nv', 'nhl-atgs-kal', 'nfl-attd-poly', 'nhl-sog-px']:
            button = page.locator(f'[data-preset-id="{preset_id}"]')
            assert f'and the {label.lower()} devig method' in button.get_attribute('data-question')
            expect(button.locator('span')).to_contain_text(label)
        assert page.locator('[data-preset-id="nhl-results-profit"]').get_attribute('data-question') == history_question
        assert page.locator('[data-preset-id="recommendations-all"]').get_attribute('data-question') == recommendation_question
        assert page.locator('[data-question]').evaluate_all("buttons => buttons.every(b => !b.dataset.question.includes('{devig_method}'))")
    selected_method, selected_label = {1280: ('power', 'Power'), 390: ('mult', 'Multiplicative'), 320: ('add', 'Additive')}[width] if local else ('probit', 'Probit')
    method_select.select_option(selected_method)
    assert page.evaluate("new Set(ASSISTANT_PRESETS.map(p => p.id)).size === 265 && ASSISTANT_PRESETS.every(p => p.question.length < 2500)")
    page.locator('#assistant-preset-sport').select_option('nhl')
    expect(page.locator('[data-question]')).to_have_count(38)
    for code, label in [('nv', 'Novig'), ('kal', 'Kalshi'), ('poly', 'Polymarket'), ('px', 'ProphetX')]:
        page.locator('#assistant-preset-search').fill(label)
        expect(page.locator('[data-question]')).to_have_count(4)
        assert f'versus {label}' in page.locator(f'[data-preset-id="nhl-atgs-{code}"]').get_attribute('data-question')
    page.locator('#assistant-preset-search').fill('Pinnacle')
    expect(page.locator('[data-question]')).to_have_count(4)
    page.locator('#assistant-preset-sport').select_option('nfl')
    expect(page.locator('[data-question]')).to_have_count(6)
    page.locator('#assistant-preset-sport').select_option('ufc')
    expect(page.locator('#assistant-preset-empty')).to_be_visible()
    page.locator('#assistant-preset-reset').click()
    expect(page.locator('[data-question]')).to_have_count(265)
    page.locator('[data-topic="movement"]').click()
    expect(page.locator('[data-question]')).to_have_count(38)
    expect(method_select).to_be_hidden()
    page.locator('#assistant-preset-sport').select_option('mlb')
    expect(page.locator('[data-question]')).to_have_count(3)
    expect(page.locator('[data-preset-id="movement-mlb-all"] strong')).to_have_text('MLB: Biggest moves')
    for sport in ['wnba', 'ncaaf', 'ncaab', 'soccer', 'cup', 'baseball_ncaa', 'ufc', 'preseason']:
        page.locator('#assistant-preset-sport').select_option(sport)
        expect(page.locator(f'[data-preset-id="movement-{sport}-all"]')).to_be_visible()
        expect(method_select).to_be_hidden()
    page.locator('#assistant-preset-sport').select_option('all')
    page.locator('[data-topic="popular"]').click()
    page.locator('#assistant-preset-search').fill('quarter-Kelly')
    expect(page.locator('[data-question]')).to_have_count(4)
    page.locator('#assistant-preset-search').fill('')
    expect(page.locator('[data-question]')).to_have_count(8)
    assert len(requests) == 0, 'Browsing must not spend a question'
    page.locator('[data-preset-id="nhl-atgs-circa"]').click()
    expect(page.locator('.assistant-message[data-role="user"]')).to_have_count(1)
    expect(page.locator('#assistant-send')).to_be_disabled()
    expect(page.locator('#assistant-intro')).not_to_have_attribute('open', '')
    page.locator('#assistant-intro summary').click()
    page.locator('[data-topic="all"]').click()
    for button in page.locator('[data-question]').all():
        expect(button).to_be_disabled()
    assert len(requests) == 1
    assert requests[0]['messages'][0]['content'].startswith('Show up to 5 current positive-EV NHL anytime goalscorer plays versus Circa')
    assert f'and the {selected_label.lower()} devig method' in requests[0]['messages'][0]['content']
    hold_response[0] = False
    reply(pending_routes.pop())
    expect(page.locator('.assistant-message[data-role="assistant"]')).to_have_count(1)
    expect(page.locator('.assistant-sources a')).to_have_count(2)
    expect(page.locator('.assistant-message strong')).to_have_text([
        '+8u', 'SOG', 'Brandt Clarke under 1.5 shots', '+123 at NV', '+5.54% EV',
        'Jonathan Lekkerimäki over 1.5 shots', 'Miro Heiskanen under 0.5 assists', 'two-line bold phrase',
    ])
    expect(page.locator('.assistant-message-body ul li')).to_have_count(2)
    expect(page.locator('.assistant-message-body ol li')).to_have_count(1)
    expect(page.locator('.assistant-message-body h3')).to_have_text('Assists')
    expect(page.locator('.assistant-message-body code')).to_have_text('pn;1')
    expect(page.locator('.assistant-message-table th')).to_have_count(5)
    expect(page.locator('.assistant-message-table tbody tr')).to_have_count(2)
    expect(page.locator('.assistant-message-table tbody tr').first.locator('td').last).to_have_text('−3.39 pp')
    assert page.locator('.assistant-message-table').evaluate('el => el.clientWidth <= el.parentElement.clientWidth')
    assert '**' not in page.locator('.assistant-message-body').inner_text()
    assert page.locator('.assistant-message-body a').count() == 0
    assert page.locator('.assistant-message strong').first.evaluate('el => Number(getComputedStyle(el).fontWeight) >= 700')
    expect(page.locator('.assistant-sources small').nth(1)).to_have_text('Source updated: Dec 5, 2026, 7:54 PM EST · 2 books')
    expect(page.locator('#assistant-allowance')).to_have_text('19 questions left today')
    assert page.evaluate('window.injected === undefined')
    assert page.locator('#assistant-messages img').count() == 0
    assert requests[0]['messages'][0]['role'] == 'user'
    page.screenshot(path=str(Path(tempfile.gettempdir()) / f'evsharps-assistant-formatting-{width}.png'), full_page=True)

    page.locator('#assistant-question').fill('What about **multiplicative**?')
    page.locator('#assistant-question').press('Enter')
    expect(page.locator('.assistant-message[data-role="assistant"]')).to_have_count(2)
    assert [entry['role'] for entry in requests[-1]['messages']] == ['user', 'assistant', 'user']
    assert page.locator('.assistant-message[data-role="user"] strong').count() == 0

    next_status[0] = 429
    page.locator('#assistant-question').fill('Try another method')
    page.locator('#assistant-send').click()
    expect(page.locator('#assistant-status')).to_contain_text('usage limit')
    expect(page.locator('#assistant-question')).to_have_value('Try another method')
    expect(page.locator('.assistant-message[data-role="user"]')).to_have_count(2)
    next_status[0] = 200
    page.locator('#assistant-send').click()
    expect(page.locator('.assistant-message[data-role="assistant"]')).to_have_count(3)
    assert len(requests[-1]['messages']) == 5

    # The picker stays available mid-conversation and supports keyboard activation.
    page.locator('#assistant-intro summary').click()
    page.locator('#assistant-preset-search').fill('quarter-Kelly')
    preset = page.locator('[data-preset-id="learn-kelly"]')
    preset.focus()
    preset.press('Enter')
    expect(page.locator('.assistant-message[data-role="assistant"]')).to_have_count(4)
    assert len(requests[-1]['messages']) == 7
    assert requests[-1]['messages'][-1]['content'].startswith('Explain flat 1u versus quarter-Kelly')

    page.locator('#assistant-intro summary').click()
    page.locator('#assistant-preset-search').fill('')
    page.locator('[data-topic="movement"]').click()
    expect(method_select).to_be_hidden()
    page.locator('[data-preset-id="movement-nhl-shortening"]').click()
    expect(page.locator('.assistant-message[data-role="assistant"]')).to_have_count(5)
    sent = requests[-1]['messages'][-1]['content']
    assert 'Movement page' in sent and 'NHL largest increases in fair probability' in sent
    assert 'last 6 hours' in sent and 'sportsbook consensus' in sent and 'percentage points' in sent
    assert selected_label.lower() + ' devig method' not in sent

    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    path = Path(tempfile.gettempdir()) / f'evsharps-assistant-{width}.png'
    page.screenshot(path=str(path), full_page=True)
    page.locator('#assistant-clear').click()
    expect(page.locator('.assistant-message')).to_have_count(0)
    expect(page.locator('#assistant-intro')).to_be_visible()
    expect(page.locator('#assistant-intro')).to_have_attribute('open', '')
    expect(method_select).to_have_value(selected_method)

    page.evaluate("window.testAuthChanged('SIGNED_OUT', null)")
    if local:
        expect(page.locator('#assistant-send')).to_be_enabled()
        expect(page.locator('#assistant-signin')).to_be_hidden()
    else:
        expect(page.locator('#assistant-send')).to_be_disabled()
        expect(page.locator('#assistant-signin')).to_be_visible()
    expect(page.locator('.assistant-message')).to_have_count(0)
    for message in ['Ask AI is currently limited to admin testing. Sharp member access is not open yet.',
                    'Ask AI requires a Sharp membership.']:
        availability[:] = [403, {'error': message}]
        page.evaluate("window.testAuthChanged('SIGNED_IN', {user:{id:'other'},access_token:'other-token'})")
        expect(page.locator('#assistant-status')).to_have_text(message)
        expect(page.locator('#assistant-question')).to_be_disabled()
        expect(page.locator('#assistant-send')).to_be_disabled()
        expect(page.locator('#assistant-signin')).to_be_hidden()
        for button in page.locator('[data-question]').all():
            expect(button).to_be_disabled()
        # Even submitting the form directly cannot bypass the unavailable state.
        before = len(requests)
        page.evaluate("document.getElementById('assistant-question').value='hello'; document.getElementById('assistant-form').requestSubmit()")
        page.wait_for_timeout(100)
        assert len(requests) == before
    assert not errors, errors
    page.close()
    print(f'PASS {width}px ({"local" if local else "production"}): 265 presets, prediction references, expanded sports, movement shortcuts, five devig options, {selected_label} submitted, filtering, keyboard, formatting, retry, auth and no overflow.', flush=True)


def check_signed_out_local(browser, base):
    for auth_script in [
        "window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:null}}),onAuthStateChange:()=>{}}})}",
        "window.supabase=undefined",
    ]:
        page = browser.new_page()
        page.add_init_script(auth_script)
        page.route('https://**/*', lambda route: route.fulfill(body='', content_type='application/javascript'))
        requests = []

        def status(route):
            requests.append(route.request)
            route.fulfill(json={'available': True})

        def chat(route):
            requests.append(route.request)
            route.fulfill(json={'answer': 'Local answer', 'remaining_today': 19})

        page.route('**/api/assistant/status', status)
        page.route('**/api/assistant/chat', chat)
        page.goto(base + '/assistant.html')
        expect(page.locator('#assistant-send')).to_be_enabled()
        expect(page.locator('#assistant-signin')).to_be_hidden()
        assert page.evaluate("PAGE_SECTIONS.some(section => section.pages.some(page => page.value === 'assistant'))")
        page.locator('[data-preset-id="nhl-atgs-circa"]').click()
        expect(page.locator('.assistant-message[data-role="assistant"]')).to_have_text('+EV SharpsLocal answer')
        assert 'and the worst devig method' in requests[-1].post_data_json['messages'][0]['content']
        assert requests and all('authorization' not in request.headers for request in requests)
        page.route('**/api/assistant/status', lambda route: route.fulfill(json={'available': False, 'message': 'Configure OPENAI_API_KEY in the API environment.'}))
        page.locator('#assistant-clear').click()
        expect(page.locator('#assistant-status')).to_contain_text('OPENAI_API_KEY')
        expect(page.locator('#assistant-send')).to_be_disabled()
        page.close()
    print('PASS localhost: signed-out chat works with or without Supabase, no empty bearer tokens, and missing API settings are displayed.', flush=True)


def check_chart_replies(browser, base, width):
    page = browser.new_page(viewport={'width': width, 'height': 900}, accept_downloads=True)
    errors, requests = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script("window.supabase = undefined")
    page.route('https://**/*', lambda route: route.fulfill(body='', content_type='application/javascript'))
    page.route('**/api/assistant/status', lambda route: route.fulfill(json={'available': True}))
    png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    valid = {'mimeType': 'image/png', 'data': png, 'alt': 'Seth Jarvis over 0.5 ATGS price history',
             'caption': 'Recorded odds <img src=x onerror="window.injected=true">'}
    replies = [
        [valid, {'mimeType': 'image/svg+xml', 'data': png}, {'mimeType': 'image/png', 'data': png + 'A' * 700000}],
        [{'mimeType': 'image/png', 'data': 'https://untrusted.example/chart.png'},
         {'mimeType': 'image/png', 'data': png[:-1]}, {'mimeType': 'image/png', 'data': 'not-an-image'}],
    ]

    def answer(route):
        requests.append(route.request.post_data_json)
        route.fulfill(json={'answer': 'Recorded prices are shown below.', 'charts': replies.pop(0)})

    page.route('**/api/assistant/chat', answer)
    page.goto(base + '/assistant.html')
    expect(page.locator('#assistant-send')).to_be_enabled()
    page.locator('#assistant-question').fill('How did Seth Jarvis ATGS move throughout the day?')
    page.locator('#assistant-send').click()
    graph = page.locator('.assistant-chart img')
    expect(graph).to_have_count(1)
    graph.scroll_into_view_if_needed()
    expect(graph).to_have_attribute('alt', valid['alt'])
    page.wait_for_function("document.querySelector('.assistant-chart img')?.naturalWidth > 0")
    assert graph.evaluate('el => el.complete && el.clientWidth <= el.parentElement.clientWidth')
    expect(page.locator('.assistant-chart figcaption span')).to_have_text(valid['caption'])
    assert page.evaluate('window.injected === undefined')
    with page.expect_download() as download_info:
        page.get_by_role('link', name='Download graph').click()
    download = download_info.value
    assert download.suggested_filename == 'ev-sharps-price-history-1.png'
    assert Path(download.path()).read_bytes() == base64.b64decode(png)
    page.locator('#assistant-question').fill('Compare the first and last prices.')
    page.locator('#assistant-send').click()
    expect(page.locator('.assistant-message[data-role="assistant"]')).to_have_count(2)
    assert page.locator('.assistant-message[data-role="assistant"]').last.locator('img').count() == 0
    assert len(requests[-1]['messages']) == 3
    assert 'iVBORw0KGgo' not in json.dumps(requests[-1])
    assert 'charts' not in requests[-1]
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    page.locator('#assistant-clear').click()
    expect(page.locator('.assistant-chart')).to_have_count(0)
    assert not errors, errors
    page.close()
    print(f'PASS charts {width}px: bounded PNG display/download, unsafe payload rejection, text-only follow-up history and reset.', flush=True)


def main():
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=str(ROOT)))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=['--disable-logging', '--log-file=' + str(Path(tempfile.gettempdir()) / 'evsharps-assistant-chromium.log')])
            for width in [1280, 390, 320]:
                check(browser, f'http://127.0.0.1:{server.server_port}', width)
            check(browser, 'https://evsharps.com', 1280, local=False)
            check_signed_out_local(browser, f'http://127.0.0.1:{server.server_port}')
            for width in [1280, 390, 320]:
                check_chart_replies(browser, f'http://127.0.0.1:{server.server_port}', width)
            browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    main()
