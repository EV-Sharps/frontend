import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { connectorConfig, createConnectorAuth, createConnectorLimiter, rejectConnectorWebsiteTokens } from './assistant-mcp-auth.mjs';
import { registerAssistantMcpRoutes } from './assistant-mcp.mjs';

const env = { ASSISTANT_MCP_ENABLED: 'true', SUPABASE_URL: 'https://auth.example.test',
  ASSISTANT_MCP_URL: 'https://api.example.test/mcp', ASSISTANT_MCP_CLIENT_IDS: 'chatgpt,claude',
  ASSISTANT_MCP_ACCESS_MODE: 'sharp' };
const config = connectorConfig(env);
const keys = await generateKeyPair('ES256');
const publicJwk = { ...await exportJWK(keys.publicKey), kid: 'test', alg: 'ES256' };
const keySet = createLocalJWKSet({ keys: [publicJwk] });
const userA = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', userB = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
// Node's fetch ignores a supplied Host. Use HTTP directly to test the public hostname
// against a loopback listener without modifying DNS or weakening the production guard.
function httpFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: init.method || 'GET',
      headers: Object.fromEntries(new Headers(init.headers)), signal: init.signal }, res => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(res.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      resolve(new Response([204, 304].includes(res.statusCode) ? null : Readable.toWeb(res), { status: res.statusCode, headers }));
      if ([204, 304].includes(res.statusCode)) res.resume();
    });
    req.on('error', reject); req.end(init.body);
  });
}
async function token(overrides = {}, signingKey = keys.privateKey) {
  return new SignJWT({ iss: config.issuer, aud: config.resource, sub: userA,
    iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
    client_id: 'chatgpt', role: 'evsharps_mcp', evsharps_mcp: true, is_anonymous: false, ...overrides })
    .setProtectedHeader({ alg: 'ES256', kid: 'test' }).sign(signingKey);
}
function membership() {
  const tiers = new Map([[userA, 'sharp'], [userB, 'sharp']]), lookups = [];
  let unavailable = false;
  const supabase = {
    from(table) {
      assert.equal(table, 'profiles'); let id, signal;
      return { select(fields) { assert.equal(fields, 'tier'); return this; },
        eq(field, value) { assert.equal(field, 'id'); id = value; return this; },
        abortSignal(value) { signal = value; return this; },
        async single() { signal?.throwIfAborted(); lookups.push(id);
          return unavailable ? { error: Error('database offline') } : { data: { tier: tiers.get(id) } }; } };
    },
    auth: { async getUser(value) { return value === 'website-session' ? { data: { user: { id: userA } } } : { error: Error('bad login') }; } },
  };
  return { supabase, tiers, lookups, unavailable: value => { unavailable = value; } };
}
test('MCP validates signed identity, purpose, audience, issuer, expiry and registered client before reading membership', async () => {
  const fixture = membership(), auth = createConnectorAuth({ config, keySet, supabase: fixture.supabase });
  assert.equal((await auth.authenticate(`Bearer ${await token()}`)).userId, userA);
  fixture.lookups.length = 0;
  for (const claims of [{ aud: 'authenticated' }, { aud: [config.resource, 'authenticated'] }, { iss: 'https://attacker.test' },
    { exp: 1 }, { client_id: 'unregistered' }, { client_id: undefined }, { role: 'authenticated' },
    { evsharps_mcp: false }, { is_anonymous: true }, { sub: 'invalid' }, { exp: undefined },
    { exp: Math.floor(Date.now() / 1000) + 3600 }, { iat: Math.floor(Date.now() / 1000) + 60 }]) {
    await assert.rejects(auth.authenticate(`Bearer ${await token(claims)}`), { status: 401 });
  }
  const other = await generateKeyPair('ES256');
  await assert.rejects(auth.authenticate(`Bearer ${await token({}, other.privateKey)}`), { status: 401 });
  for (const header of ['', 'Bearer malformed', 'Basic nope']) await assert.rejects(auth.authenticate(header), { status: 401 });
  assert.equal(fixture.lookups.length, 0);
});
test('Sharp is required every time, including downgrade and formerly privileged website admin', async () => {
  const fixture = membership(), auth = createConnectorAuth({ config, keySet, supabase: fixture.supabase });
  const header = `Bearer ${await token()}`;
  await auth.authenticate(header);
  for (const tier of ['analyst', 'free', null, 'admin']) {
    fixture.tiers.set(userA, tier);
    await assert.rejects(auth.authenticate(header), { status: 403 });
  }
  await assert.rejects(auth.authenticate(`Bearer ${await token({ sub: 'fdbcf9b5-1350-415c-99cd-87440fbaa164' })}`), { status: 403 });
  fixture.unavailable(true);
  await assert.rejects(auth.authenticate(header), { status: 503 });
});
test('consent uses a real website session and fresh Sharp membership', async () => {
  const fixture = membership(), auth = createConnectorAuth({ config, keySet, supabase: fixture.supabase });
  assert.equal(await auth.websiteMember('Bearer website-session'), userA);
  await assert.rejects(auth.websiteMember(`Bearer ${await token()}`), { status: 401 });
  fixture.tiers.set(userA, 'analyst');
  await assert.rejects(auth.websiteMember('Bearer website-session'), { status: 403 });
});

test('default admin mode admits only the verified owner for both tokens and consent', async () => {
  const fixture = membership(), owner = 'fdbcf9b5-1350-415c-99cd-87440fbaa164';
  const privateConfig = connectorConfig({ ...env, ASSISTANT_MCP_ACCESS_MODE: undefined });
  const auth = createConnectorAuth({ config: privateConfig, keySet, supabase: fixture.supabase });
  assert.equal(privateConfig.accessMode, 'admin');
  for (const sub of [userA, userB]) await assert.rejects(auth.authenticate(`Bearer ${await token({ sub })}`), { status: 403 });
  await assert.rejects(auth.websiteMember('Bearer website-session'), { status: 403 });
  assert.equal((await auth.authenticate(`Bearer ${await token({ sub: owner })}`)).userId, owner);
  fixture.supabase.auth.getUser = async () => ({ data: { user: { id: owner } } });
  assert.equal(await auth.websiteMember('Bearer owner-session'), owner);
  const other = await generateKeyPair('ES256');
  await assert.rejects(auth.authenticate(`Bearer ${await token({ sub: owner }, other.privateKey)}`), { status: 401 });
  assert.equal(fixture.lookups.length, 0);
});
test('rate limiter bounds traffic and state, then recovers after the window', () => {
  let at = 0; const limit = createConnectorLimiter({ limit: 2, maxUsers: 1, now: () => at });
  limit('a'); limit('a'); assert.throws(() => limit('a'), { status: 429 });
  assert.throws(() => limit('b'), { status: 429 });
  at = 60001; limit('b');
});
async function serve(t, options = {}) {
  const fixture = membership(), app = express(), calls = [];
  app.use(rejectConnectorWebsiteTokens);
  const dataService = { readOdds: async args => { calls.push(args); return { data: [], updated: null }; },
    positiveEV: async () => ({ rows: [] }), recommendations: async () => ({ rows: [] }),
    devigResults: async () => ({ rows: [] }), biggestMoves: async () => ({ rows: [] }) };
  const marketServices = Object.fromEntries(['searchMainMarkets','compareBookPrices','getMarketDepth','searchArbsAndMiddles','getDataStatus']
    .map(method => [method, async (args, access) => { calls.push({method,args,tier:access.tier}); assert.ok(access.signal); return {status:'ok',rows:[]}; }]));
  const connector = registerAssistantMcpRoutes(app, { env, supabase: fixture.supabase, json: express.json, marketServices,
    keySet, dataService, movement: {}, site: 'https://www.evsharps.com', logger: { warn() {} }, ...options });
  app.get('/website-private', (_req, res) => res.json({ ok: true }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, init = {}) => httpFetch(base + path, { ...init,
    headers: { Host: 'api.example.test', ...init.headers } });
  t.after(async () => { await connector.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { ...fixture, request, connector, calls, base };
}
const rpc = (body, access) => ({ method: 'POST', headers: { Authorization: `Bearer ${access}`,
  'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26' }, body: JSON.stringify(body) });
test('ChatGPT registration requires opt-in, eligible callback and membership on consent and tool requests', async t => {
  const id = 'cccccccc-cccc-4ccc-accc-cccccccccccc';
  const header = `Bearer ${await token({ client_id: id })}`;
  const fixture = membership();
  const disabled = createConnectorAuth({ config, keySet, supabase: fixture.supabase });
  await assert.rejects(disabled.authenticate(header), { status: 401 });
  const f = await serve(t, { env: { ...env, ASSISTANT_MCP_CHATGPT_DCR: 'true' } });
  let result = { data: true }, checks = 0;
  f.supabase.rpc = (name, args) => {
    assert.equal(name, 'evsharps_chatgpt_client');
    assert.deepEqual(args, { candidate: id });
    checks++;
    return { ...result, abortSignal(signal) { assert.ok(signal); } };
  };
  const consent = () => f.request('/api/assistant/mcp/access?client_id=' + id,
    { headers: { Authorization: 'Bearer website-session' } });
  const access = () => f.request('/mcp', { headers: { Authorization: header } });
  assert.equal((await consent()).status, 200);
  assert.equal((await access()).status, 405); // GET is rejected after authentication.
  assert.equal(checks, 2);
  f.tiers.set(userA, 'free');
  assert.equal((await consent()).status, 403);
  assert.equal((await access()).status, 403);
  f.tiers.set(userA, 'sharp');
  result = { data: false };
  assert.equal((await consent()).status, 403);
  assert.equal((await access()).status, 401);
  result = { error: new Error('offline') };
  assert.equal((await access()).status, 503);
  assert.equal((await f.request('/mcp', { headers: { Authorization: `Bearer ${await token({ client_id: 'claude' })}` } })).status, 405);
});
test('discovery and authentication challenge use configured URLs; origin checks and website token isolation', async t => {
  const f = await serve(t), access = await token();
  const metadata = await (await f.request('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(metadata.resource, config.resource); assert.deepEqual(metadata.authorization_servers, [config.issuer]);
  const challenge = await f.request('/mcp'); assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate'), /resource_metadata="https:\/\/api.example.test/);
  assert.equal((await f.request('/mcp', { headers: { Authorization: `Bearer ${access}` } })).status, 405);
  assert.equal((await f.request('/mcp', { headers: { Origin: 'https://attacker.test' } })).status, 403);
  assert.equal((await f.request('/mcp', { headers: { Host: 'attacker.test' } })).status, 403);
  assert.equal((await f.request('/website-private', { headers: { Authorization: `Bearer ${access}` } })).status, 403);
  assert.equal((await f.request('/website-private', { headers: { Authorization: 'Bearer website-session' } })).status, 200);
  assert.equal((await f.request('/api/assistant/mcp/access?client_id=unknown', { headers: { Authorization: 'Bearer website-session' } })).status, 403);
  assert.equal((await f.request('/api/assistant/mcp/access?client_id=chatgpt', { headers: { Authorization: 'Bearer website-session', Origin: 'https://www.evsharps.com' } })).status, 200);
});
test('MCP discovery requests sign-in without reporting a rejected token until one is supplied', async t => {
  const f = await serve(t);
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  const initial = rpc(list);
  delete initial.headers.Authorization;
  const challenge = await f.request('/mcp', initial);
  assert.equal(challenge.status, 401);
  const prefix = `Bearer resource_metadata="${config.metadataUrl}"`;
  assert.equal(challenge.headers.get('www-authenticate'), `${prefix}, scope="openid"`);
  const expired = await f.request('/mcp', rpc(list, await token({ exp: 1 })));
  assert.equal(expired.status, 401);
  assert.equal(expired.headers.get('www-authenticate'), `${prefix}, error="invalid_token"`);
  assert.equal(f.lookups.length, 0);
  const authenticated = await f.request('/mcp', rpc(list, await token()));
  assert.equal(authenticated.status, 200);
  assert.match(await authenticated.text(), /"name":"get_data_status"/);
});
test('real remote MCP client discovers sixteen read-only tools and calls the shared data tools', async t => {
  const f = await serve(t), access = await token();
  const client = new Client({ name: 'connector-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${f.base}/mcp`), {
    fetch: httpFetch,
    requestInit: { headers: { Host: 'api.example.test', Authorization: `Bearer ${access}` } },
  });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 16);
  const ev = tools.find(tool => tool.name === 'search_positive_ev');
  assert.equal(ev.inputSchema.properties.reference_book.type, 'string');
  assert.equal(ev.inputSchema.properties.reference_book.enum, undefined);
  assert.ok(ev.inputSchema.properties.reference_weights);
  const blend = await client.callTool({ name: 'search_positive_ev', arguments: {
    sport: 'nhl', prop: 'atgs', reference_book: 'circa+pn+espn', reference_weights: [2,2,1] } });
  assert.equal(blend.isError, undefined);
  assert.equal(new URL(blend.structuredContent.source.url).searchParams.get('weight'), '2-2-1');
  assert.ok(tools.some(tool => tool.name === 'search_market_history'));
  assert.ok(tools.some(tool => tool.name === 'get_price_history'));
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint && tool.title));
  const result = await client.callTool({ name: 'explain_site_terms', arguments: {} });
  assert.equal(result.isError, undefined); assert.match(result.structuredContent.source.url, /evsharps.com\/faq/);
  const search = await client.callTool({ name: 'search_props', arguments: { sport: 'nba' } });
  assert.equal(search.structuredContent.rows.length, 0); assert.equal(f.calls[0].tier, 'sharp');
  for (const [name,args] of [
    ['search_main_markets',{sport:'nba'}],
    ['compare_book_prices',{sport:'nba',scope:'main',game:'bos @ ny',market:'ml',side:'away'}],
    ['get_market_depth',{sport:'nba',game:'bos @ ny',market:'ml',line:.5,starts_at:'2026-12-09T00:00:00Z'}],
    ['search_arbs_and_middles',{sport:'nba'}],['get_data_status',{sport:'nba'}],
  ]) {
    const result=await client.callTool({name,arguments:args});
    assert.equal(result.structuredContent.status,'ok'); assert.equal(f.calls.at(-1).tier,'sharp');
    assert.ok(result.structuredContent.source.url.startsWith('https://www.evsharps.com/'));
  }
  f.tiers.set(userA, 'free');
  await assert.rejects(client.listTools());
  await assert.rejects(client.callTool({name:'get_data_status',arguments:{sport:'nba'}}));
  assert.deepEqual(f.connector.stats(), { active: 0, waiting: 0, users: 0 });
});
test('remote history calls use the shared Sharp data service and deliver PNG content', async t => {
  const points = [0, 1, 2].map(i => ({ at: new Date(Date.now() - (2 - i) * 60000).toISOString(),
    observed_at: new Date(Date.now() - (2 - i) * 60000).toISOString(), carried: false, prices: { dk: 120 - i * 10 } }));
  const selection = { id: 'a'.repeat(24), game: 'BOS @ NYK', player: null, market: 'ml', side: 'BOS',
    side_labels: ['BOS', 'NYK'], line: null, capture_status: 'recorded' };
  const dataService = { async searchMarketHistory(args, access) {
    assert.equal(access.tier, 'sharp'); assert.equal(args.scope, 'main');
    return { rows: [selection], updated_at: points.at(-1).at };
  }, async priceHistory(args, access) {
    assert.equal(access.tier, 'sharp'); assert.equal(args.side, 0); assert.ok(access.signal);
    return { sport: 'nba', day: '2026-12-08', selection, books: ['dk'], capture_interval_minutes: 30,
      points, chart_points: points, updated_at: points.at(-1).at, status: 'ok' };
  } };
  const f = await serve(t, { dataService }), access = await token();
  const client = new Client({ name: 'chart-client', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${f.base}/mcp`), { fetch: httpFetch,
    requestInit: { headers: { Host: 'api.example.test', Authorization: `Bearer ${access}` } } }));
  const found = await client.callTool({ name: 'search_market_history', arguments: { sport: 'nba', scope: 'main' } });
  assert.equal(found.structuredContent.rows[0].id, selection.id);
  const result = await client.callTool({ name: 'get_price_history', arguments: { sport: 'nba', id: selection.id, side: 0 } });
  assert.equal(result.content[1].mimeType, 'image/png'); assert.equal(result.structuredContent.chart.available, true);
  assert.equal(result.structuredContent.chart_points, undefined);
  f.tiers.set(userA, 'analyst');
  await assert.rejects(client.callTool({ name: 'get_price_history', arguments: { sport: 'nba', id: selection.id, side: 0 } }));
});
test('legacy protocol works, users are independently authorized, invalid bodies leave no active request', async t => {
  const f = await serve(t), access = await token(), other = await token({ sub: userB, client_id: 'claude' });
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  const response = await f.request('/mcp', rpc(body, access));
  assert.equal(response.status, 200); assert.match(await response.text(), /search_props/);
  f.tiers.set(userB, 'analyst');
  assert.equal((await f.request('/mcp', rpc(body, other))).status, 403);
  assert.equal((await f.request('/mcp', rpc([body, body], access))).status, 400);
  assert.equal((await f.request('/mcp', rpc({ ...body, padding: 'x'.repeat(20000) }, access))).status, 413);
  const malformed = rpc(body, access); malformed.body = '{broken';
  assert.equal((await f.request('/mcp', malformed)).status, 400);
  assert.deepEqual(f.connector.stats(), { active: 0, waiting: 0, users: 0 });
});
test('connector stays disabled without registering routes or needing OAuth secrets', () => {
  const app = { get() { assert.fail(); }, all() { assert.fail(); } };
  assert.equal(registerAssistantMcpRoutes(app, { env: {} }).enabled, false);
  assert.throws(() => connectorConfig({ ...env, ASSISTANT_MCP_URL: 'http://untrusted/mcp' }));
  assert.throws(() => connectorConfig({ ...env, ASSISTANT_MCP_CLIENT_IDS: '' }));
  assert.throws(() => connectorConfig({ ...env, ASSISTANT_MCP_ACCESS_MODE: 'everyone' }));
});

test('admin testing exposes discovery but blocks other Sharp members before any tools run', async t => {
  const f = await serve(t, { env: { ...env, ASSISTANT_MCP_ACCESS_MODE: 'admin' } });
  assert.equal((await f.request('/.well-known/oauth-protected-resource/mcp')).status, 200);
  assert.equal((await f.request('/mcp')).status, 401);
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_props', arguments: { sport: 'nba' } } };
  assert.equal((await f.request('/mcp', rpc(body, await token()))).status, 403);
  assert.equal((await f.request('/api/assistant/mcp/access', { headers: { Authorization: 'Bearer website-session' } })).status, 403);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.request('/mcp', rpc(body, await token({ sub: 'fdbcf9b5-1350-415c-99cd-87440fbaa164' })))).status, 200);
  assert.equal(f.calls.length, 1);
});

async function until(condition) {
  for (let i = 0; i < 300; i++) { if (condition()) return; await delay(10); }
  assert.fail('Condition did not become true');
}
test('a blocked membership check cannot hold the socket beyond the request deadline', async t => {
  const warnings = [], fixture = membership();
  let release, signal;
  const gate = new Promise(resolve => { release = resolve; });
  const from = fixture.supabase.from;
  fixture.supabase.from = table => ({
    ...from(table),
    abortSignal(s) { signal = s; return this; },
    async single() { await gate; return { data: { tier: 'sharp' } }; },
  });
  const f = await serve(t, { supabase: fixture.supabase, requestTimeoutMs: 200,
    logger: { warn: line => warnings.push(JSON.parse(line)) } });
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  try {
    const response = await f.request('/mcp', { ...rpc(body, await token()), signal: AbortSignal.timeout(2500) });
    assert.equal(response.status, 504);
    assert.match((await response.json()).error, /timed out/);
    assert.equal(signal.aborted, true);
  } finally { release(); }
  await delay(10);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].message, 'assistant_mcp_request');
  assert.equal(warnings[0].level, 'warn');
  assert.equal(warnings[0].phase, 'membership');
  assert.equal(warnings[0].outcome, 'timeout');
  assert.equal(warnings[0].status, 504);
  assert.equal(f.connector.stats().active, 0);
});

test('each discovery, rejected token and successful call emits one safe JSON log line', async t => {
  const lines = [];
  const f = await serve(t, { env: { ...env, ASSISTANT_MCP_LOG_REQUESTS: 'true' },
    logger: { info: (...args) => lines.push(args) } });
  const access = await token();
  const body = { jsonrpc: '2.0', id: 'private-request', method: 'tools/call',
    params: { name: 'search_props', arguments: { sport: 'nba', player: 'private-player' } } };
  for (const [credential, expected] of [[null, 401], ['private-token', 401], [access, 200]]) {
    const init = rpc(body, credential);
    if (!credential) delete init.headers.Authorization;
    init.headers['User-Agent'] = 'codex-mcp-client/private-version';
    const response = await f.request('/mcp', init);
    assert.equal(response.status, expected);
    await response.text();
  }
  const events = lines.map(args => {
    assert.equal(args.length, 1);
    assert.doesNotMatch(args[0], /[\r\n]/);
    return JSON.parse(args[0]);
  });
  assert.ok(events.every(item => item.message === 'assistant_mcp_request' && item.level === 'info'));
  assert.deepEqual(events.map(item => [item.phase, item.status]), [
    ['credentials', 401], ['token_verification', 401], ['stream', 200],
  ]);
  assert.ok(events.every(item => item.client === 'codex' && item.outcome === 'completed'));
  assert.equal(events[2].rpc, 'tools/call');
  for (const secret of ['private-', access, userA]) assert.ok(!JSON.stringify(events).includes(secret));
});

test('disconnect and deadline abort tool work and release the member slot', async t => {
  const signals = [], events = [];
  const f = await serve(t, { requestTimeoutMs: 300, logger: { warn: line => events.push(JSON.parse(line)) }, dataService: {
    readOdds: ({ signal }) => new Promise((resolve, reject) => {
      signals.push(signal); signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  } });
  const access = await token(), controller = new AbortController();
  const body = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_props', arguments: { sport: 'nba' } } };
  const first = f.request('/mcp', { ...rpc(body, access), signal: controller.signal }).then(r => r.text()).catch(() => null);
  await until(() => signals.length === 1); controller.abort(); await first;
  await until(() => f.connector.stats().active === 0);
  assert.equal(signals[0].aborted, true);
  const timedOut = await f.request('/mcp', { ...rpc(body, access), signal: AbortSignal.timeout(2500) });
  assert.equal(timedOut.status, 504);
  assert.match(timedOut.headers.get('content-type'), /application\/json/);
  assert.match((await timedOut.json()).error, /timed out/);
  await until(() => f.connector.stats().active === 0);
  assert.equal(signals[1].aborted, true);
  assert.deepEqual(events.map(item => [item.outcome, item.status]), [
    ['disconnected', null], ['timeout', 504],
  ]);
  assert.equal(events[1].phase, 'first_byte');
  assert.deepEqual(f.connector.stats(), { active: 0, waiting: 0, users: 0 });
});
test('queued requests recheck membership before accessing data', async t => {
  const gates = [];
  const f = await serve(t, { dataService: { readOdds: () => new Promise(resolve => gates.push(() => resolve({ data: [], updated: null }))) } });
  const ids = [1, 2, 3, 4].map(i => `00000000-0000-4000-8000-00000000000${i}`);
  for (const id of ids) f.tiers.set(id, 'sharp');
  const body = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_props', arguments: { sport: 'nba' } } };
  const headers = await Promise.all(ids.map(sub => token({ sub })));
  const active = headers.slice(0, 3).map(access => f.request('/mcp', rpc(body, access)).then(async r => { await r.text(); return r.status; }));
  await until(() => gates.length === 3);
  const waiting = f.request('/mcp', rpc(body, headers[3]));
  await until(() => f.connector.stats().waiting === 1);
  f.tiers.set(ids[3], 'analyst'); gates.forEach(release => release());
  assert.equal((await waiting).status, 403);
  assert.deepEqual(await Promise.all(active), [200, 200, 200]);
  assert.equal(gates.length, 3);
  assert.deepEqual(f.connector.stats(), { active: 0, waiting: 0, users: 0 });
});
test('a member can request multiple tools in parallel without duplicate-question rejection', async t => {
  const gates = [];
  const f = await serve(t, { dataService: { readOdds: () => new Promise(resolve => gates.push(() => resolve({ data: [], updated: null }))) } });
  const access = await token();
  const requests = ['nba', 'nhl', 'nfl'].map((sport, id) => f.request('/mcp', rpc({ jsonrpc: '2.0', id,
    method: 'tools/call', params: { name: 'search_props', arguments: { sport } } }, access))
    .then(async response => { await response.text(); return response.status; }));
  await until(() => gates.length === 3); gates.forEach(release => release());
  assert.deepEqual(await Promise.all(requests), [200, 200, 200]);
  assert.deepEqual(f.connector.stats(), { active: 0, waiting: 0, users: 0 });
});
