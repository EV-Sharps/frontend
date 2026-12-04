"""Offline Ask AI checks; intercepts auth and API requests, without model spend."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import json
import tempfile

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


def check(browser, base, width):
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
    availability = [200, {'available': True}]
    page.route('**/api/assistant/status', lambda route: route.fulfill(status=availability[0], json=availability[1]))
    next_status = [200]

    def answer(route):
        requests.append(route.request.post_data_json)
        if next_status[0] != 200:
            return route.fulfill(status=next_status[0], json={'error': 'The AI service is at its usage limit. Please try again later.'})
        route.fulfill(json={
            'answer': 'Recorded profit is +8u. <img src=x onerror="window.injected=true">',
            'remaining_today': 19,
            'sources': [{'label': 'NHL records', 'url': 'https://evsharps.com/cheat?sport=nhl', 'updated': '2026-12-03T12:00:00Z'},
                        {'label': 'Unsafe', 'url': 'javascript:alert(1)'},
                        {'label': 'External', 'url': 'https://untrusted.example/path'}],
        })

    page.route('**/api/assistant/chat', answer)
    page.goto(base + '/assistant.html')
    expect(page.locator('#assistant-send')).to_be_enabled()
    assert page.evaluate("getComputedStyle(document.documentElement).overflowY === 'auto'")
    page.screenshot(path=str(Path(tempfile.gettempdir()) / f'evsharps-assistant-initial-{width}.png'), full_page=True)
    page.locator('[data-question]').nth(1).click()
    assert 'NHL' in page.locator('#assistant-question').input_value()
    page.locator('#assistant-send').click()
    expect(page.locator('.assistant-message[data-role="assistant"]')).to_have_count(1)
    expect(page.locator('.assistant-sources a')).to_have_count(1)
    expect(page.locator('#assistant-allowance')).to_have_text('19 questions left today')
    assert page.evaluate('window.injected === undefined')
    assert page.locator('#assistant-messages img').count() == 0
    assert requests[0]['messages'][0]['role'] == 'user'

    page.locator('#assistant-question').fill('What about multiplicative?')
    page.locator('#assistant-question').press('Enter')
    expect(page.locator('.assistant-message[data-role="assistant"]')).to_have_count(2)
    assert [entry['role'] for entry in requests[-1]['messages']] == ['user', 'assistant', 'user']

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

    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    path = Path(tempfile.gettempdir()) / f'evsharps-assistant-{width}.png'
    page.screenshot(path=str(path), full_page=True)
    page.locator('#assistant-clear').click()
    expect(page.locator('.assistant-message')).to_have_count(0)
    expect(page.locator('#assistant-intro')).to_be_visible()

    page.evaluate("window.testAuthChanged('SIGNED_OUT', null)")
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
    print(f'PASS {width}px: MCP chat UI, sources, history, error/retry, sign-out, admin/Sharp access denials, no overflow or script execution.', flush=True)


def main():
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=str(ROOT)))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=['--disable-logging', '--log-file=' + str(Path(tempfile.gettempdir()) / 'evsharps-assistant-chromium.log')])
            for width in [1280, 390, 320]:
                check(browser, f'http://127.0.0.1:{server.server_port}', width)
            browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    main()
