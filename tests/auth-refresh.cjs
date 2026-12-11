// Offline Supabase lifecycle + real shared data-loader regressions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const authSource = fs.readFileSync(path.join(__dirname, '../auth.js'), 'utf8');
const loaderSource = fs.readFileSync(path.join(__dirname, '../page-performance.js'), 'utf8');
const session = (token = 'first', id = 'member', expires = Date.now() / 1000 + 3600) => ({
  access_token: token, expires_at: expires, user: {id, email: 'fixture@example.test'}
});
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return {promise, resolve}; };
const drain = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

function harness(initial = session()) {
  const location = new URL('https://www.evsharps.com/atgs?devig=pn&book=fd');
  const window = new EventTarget(); window.location = location;
  const document = new EventTarget(); document.visibilityState = 'visible';
  const loggedIn = {style: {}}, loggedOut = {style: {}}, upgrade = {style: {display: 'initial'}};
  document.querySelectorAll = selector => selector === '.loggedIn' ? [loggedIn, upgrade] : selector === '.loggedOut' ? [loggedOut] : [];
  document.querySelector = selector => selector === '#upgrade' ? upgrade : null;
  let current = initial, callback, reading = 0, refreshing = 0, inCallback = false;
  const store = new Map();
  const state = {sessionCalls: 0, refreshCalls: 0, profileCalls: 0, requests: [], applied: [], status: '', failRead: false, failRefresh: false};
  function emit(event, next) {
    current = next; inCallback = true;
    try { callback?.(event, next); } finally { inCallback = false; }
  }
  const client = {auth: {
    onAuthStateChange(fn) {callback = fn; return {data: {subscription: {unsubscribe() {}}}};},
    async getSession() {
      assert.equal(inCallback, false, 'Do not call Supabase APIs from its auth callback');
      state.sessionCalls++; reading++;
      try {
        if (state.readGate) return await state.readGate.promise;
        if (state.failRead) throw new Error('Offline');
        return {data: {session: current}, error: null};
      } finally {reading--;}
    },
    async refreshSession() {
      assert.equal(inCallback, false);
      state.refreshCalls++; refreshing++;
      try {
        if (state.refreshGate) return await state.refreshGate.promise;
        if (state.failRefresh) throw new Error('Refresh temporarily unavailable');
        const next = session('renewed', current.user.id);
        emit('TOKEN_REFRESHED', next);
        return {data: {session: next}, error: null};
      } finally {refreshing--;}
    }
  }};
  const ctx = vm.createContext({
    URL, URLSearchParams, Date, setTimeout, clearTimeout, Event, CustomEvent, EventTarget,
    AbortController, performance, window, document, location, IS_PACKAGED_APP: false,
    ACCESS_TOKEN: '', PAGE: 'auth-refresh-fixture', HTML: '', tableReady: Promise.resolve(),
    localStorage: {getItem: k => store.get(k) ?? null, setItem: (k,v) => store.set(k,v), removeItem: k => store.delete(k)},
    sessionStorage: {getItem: () => null, removeItem() {}},
    console: {error() {}}, supabase: {createClient: () => client}, state,
    fetch: async (_url, options) => {
      const token = options.headers.Authorization.replace('Bearer ', '');
      state.requests.push(token);
      if (state.transport) return state.transport(token);
      return response(token === 'first' && state.rejectFirst ? 401 : state.statusCode || 200, token);
    }
  });
  vm.runInContext(loaderSource, ctx);
  vm.runInContext(authSource, ctx);
  vm.runInContext(`
    initPageData = () => {};
    upsertProfile = async s => { state.profileCalls++; CURR_USER = {id:s.user.id, tier:'sharp', metadata:{}}; };
    hydrateAfterProfileLoad = () => {};
    showDataStatus = message => { state.status = message; };
    testRefresh = createDataRefresh(() => '/api/atgs', async data => {state.applied.push(data.data[0].token);});
  `, ctx);
  return {ctx, state, document, window, loggedIn, loggedOut, upgrade, emit, run: code => vm.runInContext(code, ctx),
    setSession: value => {current = value;}, reading: () => reading, refreshing: () => refreshing};
}
function response(status, token) {
  return {status, ok: status === 200, headers: {get: () => null},
    json: async () => ({data: [{token}], games: [], updated: {}})};
}

test('TOKEN_REFRESHED updates the bearer immediately, reloads once and preserves profile/UI', async () => {
  const h = harness(); await h.run('handleSession();'); await h.run('testRefresh()');
  h.upgrade.style.display = 'initial';
  h.emit('TOKEN_REFRESHED', session('second'));
  assert.equal(h.ctx.ACCESS_TOKEN, 'second');
  await drain();
  assert.deepEqual(h.state.requests, ['first','second']);
  assert.deepEqual(h.state.applied, ['first','second']);
  assert.equal(h.state.profileCalls, 1);
  assert.equal(h.upgrade.style.display, 'initial');
});

test('tab resume obtains the stored new token, including when automatic data refresh is paused', async () => {
  const h = harness(); await h.run('handleSession()'); await h.run('testRefresh()');
  h.run('testRefresh.autoRefreshEnabled = false');
  h.document.visibilityState = 'hidden'; h.document.dispatchEvent(new Event('visibilitychange'));
  h.setSession(session('from-other-tab'));
  h.document.visibilityState = 'visible'; h.document.dispatchEvent(new Event('visibilitychange'));
  await drain();
  assert.deepEqual(h.state.applied, ['first','from-other-tab']);
  assert.equal(h.run('testRefresh.autoRefreshEnabled'), false);
});

test('auth events received in the background reconcile on visibility, pageshow and reconnect', async () => {
  for (const event of ['visibilitychange', 'pageshow', 'online']) {
    const h = harness(); await h.run('handleSession()'); await h.run('testRefresh()');
    h.run('testRefresh.autoRefreshEnabled = false');
    h.document.visibilityState = 'hidden';
    if (event === 'pageshow') h.window.dispatchEvent(new Event('pagehide'));
    h.emit('TOKEN_REFRESHED', session('background-renewal'));
    await drain();
    assert.deepEqual(h.state.requests, ['first']);
    h.document.visibilityState = 'visible';
    (event === 'visibilitychange' ? h.document : h.window).dispatchEvent(new Event(event));
    await drain();
    assert.deepEqual(h.state.applied, ['first', 'background-renewal']);
    assert.deepEqual(h.state.requests, ['first', 'background-renewal']);
  }
});

test('expired token is renewed before a backend that would silently return HTTP 200 free data sees it', async () => {
  const h = harness(session('expired', 'member', Date.now()/1000-120));
  await h.run('handleSession()'); await h.run('testRefresh()'); await drain();
  assert.equal(h.state.refreshCalls, 1);
  assert.deepEqual(h.state.requests, ['renewed']);
  assert.deepEqual(h.state.applied, ['renewed']);
});

test('an explicit 401 renews and retries once; repeated 401 and 403 do not loop', async () => {
  for (const status of [200,401,403]) {
    const h = harness(); await h.run('handleSession()');
    h.state.rejectFirst = true; h.state.statusCode = status;
    await h.run('testRefresh()'); await drain();
    assert.equal(h.state.refreshCalls, 1);
    if (status === 200) assert.deepEqual(h.state.applied, ['renewed']);
    else assert.deepEqual(h.state.applied, []);
    assert.equal(h.state.requests.length, 2);
  }
  const forbidden=harness(); await forbidden.run('handleSession()'); forbidden.state.statusCode=403;
  await forbidden.run('testRefresh()'); await drain();
  assert.equal(forbidden.state.refreshCalls,0); assert.equal(forbidden.state.requests.length,1);
});

test('network/refresh failures retain existing data and never send an anonymous fallback', async () => {
  const h = harness(); await h.run('handleSession()'); await h.run('testRefresh()');
  h.state.failRead = true;
  await h.run('testRefresh()');
  assert.deepEqual(h.state.requests, ['first']);
  assert.deepEqual(h.state.applied, ['first']);
  assert.match(h.state.status, /refresh your sign-in/);
  h.state.failRead = false; h.setSession(session('expired','member',Date.now()/1000-10)); h.state.failRefresh = true;
  await h.run('testRefresh()');
  assert.deepEqual(h.state.requests, ['first']);
  h.state.failRefresh = false;
  await h.run('testRefresh()'); await drain();
  assert.deepEqual(h.state.applied, ['first','renewed']);
});

test('concurrent reads and forced refresh requests share Supabase work', async () => {
  const h = harness(); await h.run('handleSession()');
  h.state.readGate = deferred();
  const a=h.run('getFreshAccessToken()'), b=h.run('getFreshAccessToken()');
  assert.equal(h.reading(), 1);
  h.state.readGate.resolve({data:{session:session()}}); await Promise.all([a,b]); delete h.state.readGate;
  h.state.refreshGate=deferred();
  const c=h.run('getFreshAccessToken({forceRefresh:true})'), d=h.run('getFreshAccessToken({forceRefresh:true})');
  await drain();
  assert.equal(h.refreshing(), 1);
  h.state.refreshGate.resolve({data:{session:session('renewed')}}); await Promise.all([c,d]);
  assert.equal(h.state.refreshCalls, 1); await drain();
});

test('late old-token/free response is discarded when auth changes during the request', async () => {
  const h=harness(); await h.run('handleSession()');
  const held=deferred(); h.state.transport=token=>token==='first'?held.promise:Promise.resolve(response(200,token));
  const pending=h.run('testRefresh()'); await drain();
  h.emit('TOKEN_REFRESHED',session('second')); await drain();
  held.resolve(response(200,'free-data')); await pending; await drain();
  assert.deepEqual(h.state.applied,['second']);
  assert.deepEqual(h.state.requests,['first','second']);
});

test('sign-out clears globals/cache and replaces paid rows; late reads cannot restore the old account', async () => {
  const h=harness(); await h.run('handleSession()'); await h.run('testRefresh()');
  const gate=deferred(); h.state.readGate=gate; const read=h.run('getFreshAccessToken()');
  h.emit('SIGNED_OUT',null);
  assert.equal(h.ctx.ACCESS_TOKEN,''); assert.equal(h.run('CURR_SESSION'),null); assert.equal(h.run('CURR_USER'),null);
  delete h.state.readGate; // Subsequent reads should see the actual signed-out state.
  h.state.transport=token=>Promise.resolve(response(200,token));
  assert.equal(h.loggedIn.style.display,'none'); assert.equal(h.loggedOut.style.display,'');
  gate.resolve({data:{session:session('stale')}});
  assert.equal(await read,''); await drain();
  assert.equal(h.ctx.ACCESS_TOKEN,'');
  assert.deepEqual(h.state.applied,['first','']);
});
