"""Offline browser checks: python -B tests/auth-return.py [--webkit-executable PATH]."""
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import importlib.util
import argparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("profile_checks", ROOT / "tests/profile-table-scale.py")
profile_checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(profile_checks)

SOURCE_PAGE = """<!doctype html><html><body>
<div id="auth-buttons"><button id="google" class="loggedOut" onclick="loginWithGoogle()">Google</button>
<button id="discord" class="loggedOut" onclick="loginWithDiscord()">Discord</button></div>
<script src="/shared.js"></script><script src="/auth.js"></script>
<script>PAGE = 'auth-fixture'; handleSession().then(() => document.body.dataset.ready = 'true');</script>
</body></html>"""

MOCK_AUTH = """window.supabase = {createClient() {
    const user = {id: 'offline-return-fixture', email: 'return@example.test', identities: []};
    const profile = {id: user.id, tier: 'sharp', metadata: {}};
    if (location.hash.includes('access_token=fixture')) {
        localStorage.setItem('fixture-session', 'true');
        // The SDK consumes the callback before handleSession reads it.
        history.replaceState(null, '', location.pathname);
    }
    return {
        auth: {
            async getSession() {return {data: {session: localStorage.getItem('fixture-session')
                ? {user, access_token: 'fixture'} : null}};},
            async signInWithOAuth({provider, options}) {
                sessionStorage.setItem('fixture-provider', provider);
                location.assign(options.redirectTo + '#access_token=fixture&refresh_token=fixture');
                return {data: {}, error: null};
            }
        },
        from() {return {select() {return {eq() {return {
            async maybeSingle() {return {data: profile, error: null};}
        };}};}};}
    };
}};"""


def check(browser, origin, provider):
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.set_default_timeout(10000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.add_init_script(MOCK_AUTH)
    page.route("https://**/*", lambda route: route.fulfill(body="", content_type="application/javascript"))
    page.route("**/api/**", lambda route: route.fulfill(json={}))
    page.route("**/nba.html?**", lambda route: route.fulfill(body=SOURCE_PAGE, content_type="text/html"))
    target = f"{origin}/nba.html?prop=pts&devig=pn&method=power&book=fd,dk#odds"
    page.goto(target)
    page.wait_for_function("document.body.dataset.ready === 'true'")
    page.locator(f"#{provider}").click()
    page.wait_for_function("localStorage.getItem('fixture-session') && document.body.dataset.ready === 'true'")
    assert page.url == target, page.url
    assert page.evaluate("ACCESS_TOKEN") == "fixture"
    assert page.evaluate("sessionStorage.getItem('fixture-provider')") == provider
    assert page.evaluate("sessionStorage.getItem('ev_auth_return_v1')") is None
    assert page.evaluate("JSON.parse(localStorage.getItem('cached_profile')).id") == "offline-return-fixture"
    # A later intentional Profile visit must stay on Profile, even with stale return state.
    page.evaluate("sessionStorage.setItem('ev_auth_return_v1', JSON.stringify({path:'/nba.html',created:Date.now()}))")
    page.goto(f"{origin}/profile.html")
    page.wait_for_function("document.body.dataset.profileState === 'ready'")
    assert page.url == f"{origin}/profile.html"
    assert page.locator("#profile-username").inner_text() == "return@example.test"
    assert not errors, errors
    page.close()
    print(f"PASS: {browser.browser_type.name} {provider} callback restores URL and session; Profile stays accessible", flush=True)


def main():
    parser = argparse.ArgumentParser(description="Check the real Profile callback with mocked OAuth and source page.")
    parser.add_argument("--webkit-executable", help="Also check WebKit using this browser executable.")
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(profile_checks.Quiet, directory=str(ROOT)))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as playwright:
            browsers = [(playwright.chromium, {})]
            if args.webkit_executable:
                browsers.append((playwright.webkit, {"executable_path": args.webkit_executable}))
            for engine, options in browsers:
                browser = engine.launch(headless=True, **options)
                for provider in ("google", "discord"):
                    check(browser, f"http://localhost:{server.server_port}", provider)
                browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
