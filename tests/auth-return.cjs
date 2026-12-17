const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../auth.js'), 'utf8');
const KEY = 'ev_auth_return_v1';
const user = {id: 'return-fixture', email: 'fixture@example.test'};

function setup({url = 'https://www.evsharps.com/nba?prop=pts&devig=pn&book=fd,dk#odds',
  storage = new Map(), session = null, blocked = false, cleanCallback = false, fail = false} = {}) {
  const location = new URL(url), calls = {oauth: [], redirects: [], profile: 0, init: 0};
  location.replace = value => calls.redirects.push(value);
  const context = vm.createContext({
    URL, URLSearchParams, Date, setTimeout, clearTimeout, Event, IS_PACKAGED_APP: false,
    HTML: location.hostname === 'localhost' ? '.html' : '',
    PAGE: location.pathname.includes('profile') ? 'profile' : 'nba',
    ACCESS_TOKEN: '', window: {location}, location,
    localStorage: {getItem: () => null, setItem() {}},
    sessionStorage: {
      getItem: key => { if (blocked) throw new Error('Storage blocked'); return storage.get(key) ?? null; },
      setItem: (key, value) => { if (blocked) throw new Error('Storage blocked'); storage.set(key, value); },
      removeItem: key => { if (blocked) throw new Error('Storage blocked'); storage.delete(key); }
    },
    console: {error() {}},
    document: {querySelector: () => ({style: {}}), querySelectorAll: () => []},
    supabase: {createClient: () => {
      if (cleanCallback) { location.hash = ''; location.search = ''; }
      return {auth: {
        signInWithOAuth: async options => {
          calls.oauth.push({options, pending: storage.get(KEY)});
          if (fail === 'throw') throw new Error('Offline');
          return {data: {}, error: fail ? {message: 'Provider unavailable'} : null};
        },
        getSession: async () => ({data: {session}})
      }};
    }},
    calls
  });
  vm.runInContext(source, context);
  vm.runInContext(`preserveReferralBeforeSignIn = async () => {};
    initPageData = () => calls.init++;
    upsertProfile = async session => { calls.profile++; CURR_SESSION = session; CURR_USER = {id:session.user.id}; };`, context);
  return {context, calls, storage, run: code => vm.runInContext(code, context)};
}

for (const provider of ['Google', 'Discord']) {
  test(`${provider} returns to the starting page with filters and hash after the existing callback`, async () => {
    const start = setup();
    await start.run(`loginWith${provider}()`);
    const request = start.calls.oauth[0];
    assert.equal(request.options.provider, provider.toLowerCase());
    assert.equal(request.options.options.redirectTo, 'https://www.evsharps.com/profile');
    assert.ok(request.pending, 'destination must be persisted before leaving for OAuth');
    const pending = JSON.parse(request.pending);
    assert.equal(pending.path, '/nba?prop=pts&devig=pn&book=fd,dk#odds');
    const callback = setup({url: 'https://www.evsharps.com/profile#access_token=fixture&refresh_token=fixture',
      storage: start.storage, session: {user, access_token: 'fixture'}, cleanCallback: true});
    const result = await callback.run('handleSession()');
    assert.equal(result.redirected, true);
    assert.equal(callback.calls.profile, 1, 'create/refresh the profile before returning');
    assert.deepEqual(callback.calls.redirects, [pending.path]);
    assert.equal(start.storage.has(KEY), false, 'the return destination is single-use');
    await callback.run('handleSession()');
    assert.equal(callback.calls.redirects.length, 1);
  });
}

test('a caller can choose a specific same-site destination', async () => {
  const f = setup();
  await f.run("loginWithGoogle('/main?sport=nfl&book=dk#odds')");
  assert.equal(JSON.parse(f.storage.get(KEY)).path, '/main?sport=nfl&book=dk#odds');
});

test('homepage sign-in uses the saved start page for both profile URL formats', async () => {
  for (const path of ['/profile.html?from=home', '/profile?from=home']) {
    const start = setup({url: 'https://www.evsharps.com' + path});
    await start.run('loginWithGoogle()');
    const callback = setup({url: 'https://www.evsharps.com/profile#access_token=fixture',
      storage: start.storage, session: {user, access_token:'fixture'}, cleanCallback:true});
    await callback.run(`
      const PAGE_SECTIONS = [{pages: [{value:'movement?sport=nhl', tier:'sharp'}]}];
      function getPageUrl(value) { return './' + value; }
      upsertProfile = async () => {
        CURR_USER = {id:CURR_SESSION.user.id, tier:'sharp', metadata:{start_page:'movement?sport=nhl'}};
      };
      handleSession();
    `);
    assert.deepEqual(callback.calls.redirects, ['/movement?sport=nhl']);
  }
});

test('local development preserves .html routes and the local callback origin', async () => {
  const f = setup({url: 'http://localhost:3000/nhl.html?prop=sog&method=power'});
  await f.run('loginWithDiscord()');
  assert.equal(f.calls.oauth[0].options.options.redirectTo, 'http://localhost:3000/profile.html');
  const callback = setup({url: 'http://localhost:3000/profile.html?code=fixture',
    storage: f.storage, session: {user, access_token: 'fixture'}, cleanCallback: true});
  await callback.run('handleSession()');
  assert.deepEqual(callback.calls.redirects, ['/nhl.html?prop=sog&method=power']);
});

test('ordinary Profile visits do not consume a pending return or redirect', async () => {
  const storage = new Map([[KEY, JSON.stringify({path: '/nba', created: Date.now()})]]);
  const f = setup({url: 'https://www.evsharps.com/profile', storage, session: {user}});
  await f.run('handleSession()');
  assert.deepEqual(f.calls.redirects, []);
  assert.ok(storage.has(KEY));
});

test('signing in from Profile stays there without a redirect loop', async () => {
  const start = setup({url: 'https://www.evsharps.com/profile'});
  await start.run('loginWithGoogle()');
  const callback = setup({url: 'https://www.evsharps.com/profile#access_token=fixture',
    storage: start.storage, session: {user}, cleanCallback: true});
  await callback.run('handleSession()');
  assert.deepEqual(callback.calls.redirects, []);
  assert.equal(start.storage.has(KEY), false);
});

test('failed and unauthenticated callbacks cannot trigger a return', async () => {
  for (const options of [{url: 'https://www.evsharps.com/profile?error=denied&code=fixture', session: {user}},
    {url: 'https://www.evsharps.com/profile#access_token=fixture&error_description=Denied', session: {user}},
    {url: 'https://www.evsharps.com/profile#access_token=fixture', session: null}]) {
    const storage = new Map([[KEY, JSON.stringify({path: '/nba', created: Date.now()})]]);
    const f = setup({...options, storage});
    await f.run('handleSession()');
    assert.deepEqual(f.calls.redirects, []);
  }
});

test('expired, malformed and external destinations safely fall back to Profile', async () => {
  for (const saved of ['not json', JSON.stringify({path:'/nba',created:Date.now()-31*60*1000}),
    JSON.stringify({path:'/nba',created:Date.now()+60000}), JSON.stringify({path:'/nba'}),
    ...['https://evil.example/nba', '//evil.example', 'javascript:alert(1)',
      'https://www.evsharps.com//evil.example', '/\\evil.example'].map(path => JSON.stringify({path,created:Date.now()}))]) {
    const f = setup({url: 'https://www.evsharps.com/profile#access_token=fixture',
      storage: new Map([[KEY, saved]]), session: {user}});
    await f.run('handleSession()');
    assert.deepEqual(f.calls.redirects, []);
    assert.equal(f.storage.has(KEY), false);
  }
});

test('auth tokens are stripped without losing ordinary filters or page anchors', () => {
  const f = setup();
  assert.equal(f.run("authReturnPath('/nba?prop=pts&access_token=secret&code=secret#access_token=secret&refresh_token=secret')"), '/nba?prop=pts');
  assert.equal(f.run("authReturnPath('/nba?prop=pts#odds')"), '/nba?prop=pts#odds');
});

test('storage failures do not break sign-in', async () => {
  const f = setup({blocked: true});
  await f.run('loginWithGoogle()');
  assert.equal(f.calls.oauth.length, 1);
  const callback = setup({url: 'https://www.evsharps.com/profile#access_token=fixture', blocked: true, session: {user}});
  await callback.run('handleSession()');
  assert.equal(callback.calls.profile, 1);
  assert.deepEqual(callback.calls.redirects, []);
});

test('provider startup failures clear pending return state', async () => {
  for (const fail of [true, 'throw']) {
    const f = setup({fail});
    await f.run('loginWithDiscord()');
    assert.equal(f.storage.has(KEY), false);
  }
});

test('separate tabs retain independent login destinations', async () => {
  const nba = setup(), nfl = setup({url: 'https://www.evsharps.com/nfl?prop=rec'});
  await nba.run('loginWithGoogle()');
  await nfl.run('loginWithDiscord()');
  assert.equal(JSON.parse(nba.storage.get(KEY)).path, '/nba?prop=pts&devig=pn&book=fd,dk#odds');
  assert.equal(JSON.parse(nfl.storage.get(KEY)).path, '/nfl?prop=rec');
});
