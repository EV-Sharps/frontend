import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { setImmediate as turn } from 'node:timers/promises';

const script = await readFile(new URL('../assistant-connect.js', import.meta.url), 'utf8');
function fixture({ session = { access_token: 'website-token' }, allow = true, search = '?authorization_id=auth-request-123', grants = [] } = {}) {
  const elements = new Map(), calls = [], redirects = [];
  function element() { return { hidden: true, disabled: false, textContent: '', children: [], handlers: {},
    addEventListener(name, fn) { this.handlers[name] = fn; }, append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; }, remove() { this.removed = true; } }; }
  const $ = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const state = { session, allow, listener: null, details: { authorization_id: 'auth-request-123',
    client: { id: 'client-1', name: 'Test app' }, scope: 'openid' } };
  const oauth = {
    async getAuthorizationDetails(id) { calls.push(['details', id]); return { data: state.details }; },
    async approveAuthorization(id, options) { calls.push(['approve', id, options]); return { data: { redirect_url: 'https://chatgpt.com/callback?code=test' } }; },
    async denyAuthorization(id, options) { calls.push(['deny', id, options]); return { data: { redirect_url: 'https://chatgpt.com/callback?error=access_denied' } }; },
    async listGrants() { return { data: grants }; },
    async revokeGrant(options) { calls.push(['revoke', options]); return { data: {} }; },
  };
  const context = vm.createContext({ document: { getElementById: $, createElement: element },
    location: { search, assign: url => redirects.push(url) }, URL, URLSearchParams, AbortSignal, setTimeout: setImmediate,
    API_BASE: 'https://api.test', IS_LOCALHOST: false, rememberAuthReturn: () => calls.push(['return']),
    SB: { auth: { oauth, async getSession() { return { data: { session: state.session } }; },
      async signInWithPassword({ email, password }) {
        if (email !== 'demo@example.test' || password !== 'fixture') return { error: true };
        state.session = { access_token: 'demo-token' };
        state.listener('SIGNED_IN', state.session);
        return { data: { session: state.session } };
      },
      onAuthStateChange(fn) { state.listener = fn; } } },
    async fetch(url, init) { calls.push(['access', String(url), init]);
      return { ok: state.allow, json: async () => state.allow ? { allowed: true } : { error: 'An active Sharp membership is required.' } }; },
  });
  vm.runInContext(script, context);
  return { $, state, calls, redirects, oauth };
}
test('signed-out consent keeps the authorization request through existing login return handling', async () => {
  const f = fixture({ session: null }); await turn();
  assert.equal(f.$('connect-signin').hidden, false);
  assert.equal(f.$('connect-consent').hidden, true);
  f.$('connect-signin').handlers.click(); assert.equal(f.calls[0][0], 'return');
  assert.equal(f.redirects.length, 0);
});
test('password login retains the pending authorization and requires explicit consent', async () => {
  const f = fixture({ session: null }); await turn();
  const submit = () => f.$('connect-login').handlers.submit({ preventDefault() {} });
  f.$('connect-address').value = 'demo@example.test';
  f.$('connect-password').value = 'wrong';
  await submit();
  assert.equal(f.$('connect-password').value, '');
  assert.equal(f.$('connect-consent').hidden, true);
  f.$('connect-password').value = 'fixture';
  await submit(); await turn();
  assert.equal(f.$('connect-email').hidden, true);
  assert.equal(f.$('connect-consent').hidden, false);
  assert.ok(f.calls.some(([name,id]) => name === 'details' && id === 'auth-request-123'));
  assert.equal(f.redirects.length, 0);
});
test('Sharp consent requires an explicit click, rechecks access, and uses safe text nodes', async () => {
  const f = fixture(); f.state.details.client.name = '<img src=x onerror=alert(1)>'; await turn();
  assert.equal(f.$('connect-consent').hidden, false);
  assert.match(f.$('connect-app').textContent, /<img/);
  assert.equal(f.calls.some(call => call[0] === 'approve'), false);
  await f.$('connect-approve').handlers.click();
  const approved = f.calls.find(call => call[0] === 'approve');
  assert.equal(approved[2].skipBrowserRedirect, true);
  assert.equal(f.calls.filter(call => call[0] === 'access').length, 3);
  assert.match(f.redirects[0], /^https:\/\/chatgpt.com/);
});
test('non-Sharp and mid-consent downgrade cannot approve a connection', async () => {
  const denied = fixture({ allow: false }); await turn();
  assert.equal(denied.$('connect-consent').hidden, true);
  assert.equal(denied.calls.some(call => call[0] === 'details'), false);
  const changed = fixture(); await turn(); changed.state.allow = false;
  await changed.$('connect-approve').handlers.click();
  assert.equal(changed.calls.some(call => call[0] === 'approve'), false);
  assert.equal(changed.redirects.length, 0);
});
test('cancel rejects the OAuth request and account switching hides prior consent', async () => {
  const f = fixture(); await turn(); await f.$('connect-deny').handlers.click();
  assert.equal(f.calls.some(call => call[0] === 'deny'), true);
  assert.match(f.redirects[0], /access_denied/);
  f.state.session = null; f.state.listener('SIGNED_OUT', null); await turn();
  assert.equal(f.$('connect-consent').hidden, true); assert.equal(f.$('connect-approve').disabled, true);
});
test('expired and unsafe redirect responses do not redirect the browser', async () => {
  const f = fixture(); f.state.details = { redirect_url: 'javascript:alert(1)' }; await turn();
  assert.equal(f.redirects.length, 0); assert.match(f.$('connect-status').textContent, /invalid redirect/);
  const expired = fixture({ search: '?authorization_id=!' }); await turn();
  assert.equal(expired.calls.length, 0); assert.match(expired.$('connect-status').textContent, /invalid/);
});
test('members can revoke apps after their membership ends without an access check', async () => {
  const f = fixture({ allow: false, search: '', grants: [{ client: { id: 'old-client', name: 'Claude' } }] });
  await turn(); assert.equal(f.$('connect-grants').hidden, false);
  const li = f.$('connect-grant-list').children[0]; await li.children[1].handlers.click();
  assert.equal(f.calls.find(call => call[0] === 'revoke')[1].clientId, 'old-client');
  assert.equal(f.calls.some(call => call[0] === 'access'), false);
  assert.equal(li.removed, true);
});
