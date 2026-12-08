import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import express from 'express';
import { registerSharpMoneyRoute } from './sharp_money_route.mjs';
import { sharpMoneyFixture } from './sharp_money_fixture.mjs';

const NOW = Date.parse('2026-10-29T16:00:00Z');
const iso = offset => new Date(NOW + offset).toISOString();
const encode = value => gzipSync(JSON.stringify(value));

function setup(overrides = {}) {
  let handler, clock = NOW, snapshot = encode(sharpMoneyFixture(NOW));
  const calls = { reads: [], tiers: [] };
  const dependencies = {
    getTier: async auth => { calls.tiers.push(auth); return 'sharp'; },
    getEV: async opts => { calls.reads.push(opts); return snapshot; },
    getSnapshotMetadata: () => ({ dataset: 'sharp_money' }), now: () => clock, ...overrides,
  };
  registerSharpMoneyRoute({ get(path, fn) { assert.equal(path, '/api/sharp-money'); handler = fn; } }, dependencies);
  return { calls, dependencies, setNow: value => { clock = value; }, replace: value => { snapshot = value; },
    async run(headers = { authorization: 'Bearer test' }, query = {}) {
      const res = { statusCode: 200, headers: {},
        set(key, value) { this.headers[key] = value; return this; },
        status(value) { this.statusCode = value; return this; }, json(body) { this.body = body; return this; } };
      await handler({ headers, query }, res);
      return res;
    },
  };
}

test('Sharp requests read only the private exact dataset and receive all three scorer sports', async () => {
  const s = setup(), res = await s.run(undefined, { free: true, props: 'atgs' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assert.equal(res.body.status, 'ok');
  assert.deepEqual(res.body.data, sharpMoneyFixture(NOW).data);
  assert.deepEqual(s.calls, { tiers: ['Bearer test'], reads: [{ props: 'sharp_money' }] });
  assert.equal(res.body.fixture, true);
});

test('anonymous requests are rejected before loading or decoding private data', async () => {
  const s = setup(), res = await s.run({});
  assert.equal(res.statusCode, 401);
  assert.deepEqual(s.calls, { reads: [], tiers: [] });
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
});

for (const tier of ['free', 'analyst', null, undefined]) test(`${tier} tier cannot read the full Sharp Money feed`, async () => {
  const s = setup({ getTier: async () => tier }), res = await s.run();
  assert.equal(res.statusCode, 403); assert.equal(s.calls.reads.length, 0);
});

test('explicit local development mode follows the existing Sharp route preview behavior', async () => {
  const s = setup({ dev: true }), res = await s.run({});
  assert.equal(res.statusCode, 200); assert.equal(s.calls.tiers.length, 0);
});

for (const dataset of [undefined, 'sharp_money_free', 'atgs', 'recommendations']) {
  test(`wrong metadata (${dataset}) cannot be decoded as Sharp Money`, async () => {
    const s = setup({ getSnapshotMetadata: () => dataset ? { dataset } : undefined });
    assert.equal((await s.run()).statusCode, 503);
  });
}

test('valid expired snapshots return empty data and stale coverage, even from a cached buffer', async () => {
  const s = setup();
  assert.equal((await s.run()).body.data.length, 3);
  s.setNow(NOW + 300_000);
  const res = await s.run();
  assert.equal(res.statusCode, 200); assert.equal(res.body.status, 'stale');
  assert.deepEqual(res.body.data, []);
  assert.ok(res.body.coverage.every(item => item.status === 'stale' && item.rows === 0));
});

test('kickoff is exclusive and filtering updates counts without mutating the cached payload', async () => {
  const s = setup(), payload = sharpMoneyFixture(NOW);
  payload.data[0].startsAt = iso(0);
  payload.data[1].startsAt = iso(-1);
  payload.data[2].startsAt = iso(240_000);
  s.replace(encode(payload));
  let res = await s.run();
  assert.deepEqual(res.body.data.map(row => row.sport), ['mlb']);
  assert.deepEqual(res.body.coverage.map(row => row.rows), [0, 0, 1]);
  s.setNow(NOW + 240_000);
  res = await s.run(); assert.equal(res.body.status, 'empty'); assert.deepEqual(res.body.data, []);
  s.setNow(NOW); assert.equal((await s.run()).body.data.length, 1);
});

test('future observations, expired offers, stale observations and invalid aggregate lifetimes fail closed', async () => {
  const edits = [
    { updated: iso(1) }, { updated: iso(-300_001) }, { expiresAt: iso(0) },
    { expiresAt: iso(300_000) }, { updated: '2026-10-29T15:59:40' },
    { expiresAt: iso(-30_000) }, { supportStake: -1 }, { odds: 80 },
    { priceAdvantagePct: 0 }, { venues: [] },
  ];
  for (const edit of edits) {
    const s = setup(), payload = sharpMoneyFixture(NOW);
    payload.data = [payload.data[0]];
    payload.data[0].offers = [{ ...payload.data[0].offers[0], ...edit }];
    s.replace(encode(payload));
    const res = await s.run();
    assert.equal(res.statusCode, 200); assert.deepEqual(res.body.data, [], JSON.stringify(edit));
  }
});

test('an expired contributing venue invalidates its aggregate but leaves other sportsbook offers current', async () => {
  const s = setup(), payload = sharpMoneyFixture(NOW);
  payload.data = [payload.data[0]];
  payload.data[0].offers[0].venues.push({ ...payload.data[0].offers[0].venues[0], book: 'nv', expiresAt: iso(0) });
  s.replace(encode(payload));
  assert.deepEqual((await s.run()).body.data[0].offers.map(offer => offer.book), ['dk']);
});

test('duplicate, unknown, future-observed and over-age venues are never included in support totals', async () => {
  for (const edit of [{ book: 'unknown' }, { updated: iso(1) }, { updated: iso(-300_001) }, { levels: 0 }]) {
    const s = setup(), payload = sharpMoneyFixture(NOW);
    payload.data = [payload.data[0]];
    payload.data[0].offers = [payload.data[0].offers[0]];
    Object.assign(payload.data[0].offers[0].venues[0], edit);
    s.replace(encode(payload)); assert.deepEqual((await s.run()).body.data, []);
  }
  const s = setup(), payload = sharpMoneyFixture(NOW);
  payload.data[0].offers[0].venues.push(payload.data[0].offers[0].venues[0]);
  s.replace(encode(payload)); assert.deepEqual((await s.run()).body.data[0].offers.map(offer => offer.book), ['dk']);
});

test('Circa, Pinnacle and exchanges are references only, never sportsbook offers', async () => {
  const s = setup(), payload = sharpMoneyFixture(NOW), offer = payload.data[0].offers[0];
  payload.data = [payload.data[0]];
  payload.data[0].offers = ['circa', 'pn', 'pinnacle', 'pinny', 'nv', 'novig', 'kal', 'kalshi', 'px', 'prophetx', 'poly', 'mb', 'unknown']
    .map(book => ({ ...offer, book }));
  s.replace(encode(payload)); assert.deepEqual((await s.run()).body.data, []);
});

test('malformed rows do not take down valid rows and duplicate row/book ids are not repeated', async () => {
  const s = setup(), payload = sharpMoneyFixture(NOW);
  payload.data.push(null, { ...payload.data[0], id: 'bad-prop', prop: 'sog' },
    { ...payload.data[0], id: 'bad-line', line: 1.5 }, { ...payload.data[0], id: 'bad-side', side: 'yes' },
    { ...payload.data[0], id: 'bad-time', startsAt: 'today' }, payload.data[0]);
  payload.data[0].offers.push(payload.data[0].offers[0]);
  s.replace(encode(payload)); const res = await s.run();
  assert.equal(res.body.data.length, 3); assert.equal(res.body.data[0].offers.length, 2);
});

test('invalid links and histories are removed without hiding an otherwise usable offer', async () => {
  for (const url of ['javascript:alert(1)', 'data:text/plain,hello', 'https://user:password@example.com', '/relative', {}]) {
    const s = setup(), payload = sharpMoneyFixture(NOW);
    payload.data[0].offers[0].url = url;
    payload.data[0].offers[0].history.lastSeen = iso(1);
    s.replace(encode(payload)); const offer = (await s.run()).body.data[0].offers[0];
    assert.equal(offer.url, null); assert.equal(offer.history, undefined);
  }
});

test('valid additional producer fields and public HTTPS links remain available', async () => {
  const s = setup(), payload = sharpMoneyFixture(NOW);
  payload.config = { minSupportStake: 100 };
  payload.data[0].position = 'D';
  payload.data[0].offers[0].url = 'https://example.com/market';
  payload.data[0].offers[0].basis = 'resting orders, before fees';
  s.replace(encode(payload)); const res = await s.run();
  assert.deepEqual(res.body.config, payload.config);
  assert.equal(res.body.data[0].position, 'D');
  assert.equal(res.body.data[0].offers[0].url, 'https://example.com/market');
  assert.equal(res.body.data[0].offers[0].basis, 'resting orders, before fees');
});

test('book price changes after the last exchange observation retain their valid history points', async () => {
  const s = setup(), payload = sharpMoneyFixture(NOW), history = payload.data[0].offers[0].history;
  history.points.push({ at: iso(-1), odds: 850, supportStake: 120, priceAdvantagePct: 11.76 });
  s.replace(encode(payload));
  assert.deepEqual((await s.run()).body.data[0].offers[0].history, history);
});

test('malformed snapshots cannot reuse the last valid buffer', async () => {
  const s = setup(), payload = sharpMoneyFixture(NOW);
  assert.equal((await s.run()).statusCode, 200);
  for (const value of [null, [], {}, { ...payload, schemaVersion: 2 }, { ...payload, data: {} },
    { ...payload, expiresAt: iso(300_001) }, { ...payload, generatedAt: iso(1) },
    { ...payload, coverage: [{ sport: 'nba', status: 'ok', rows: 1 }] },
    { ...payload, sports: ['nhl', 'nba'] }, { ...payload, generatedAt: '2026-10-29T16:00:00' }]) {
    s.replace(encode(value)); assert.equal((await s.run()).statusCode, 503, JSON.stringify(value));
  }
  for (const buffer of [Buffer.from('not gzip'), gzipSync('not JSON'), 'not a buffer']) {
    s.replace(buffer); assert.equal((await s.run()).statusCode, 503);
  }
  s.replace(encode(payload)); assert.equal((await s.run()).statusCode, 200);
});

test('decoded output is bounded before parsing', async () => {
  const s = setup(); s.replace(gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1, 0x20)));
  assert.equal((await s.run()).statusCode, 503);
});

test('a legitimately empty current snapshot preserves its coverage explanation', async () => {
  const s = setup(), payload = sharpMoneyFixture(NOW);
  payload.data = []; payload.coverage[0] = { sport: 'nhl', status: 'no_qualifying_offers', rows: 0 };
  s.replace(encode(payload)); const res = await s.run();
  assert.equal(res.body.status, 'empty'); assert.equal(res.body.coverage[0].status, 'no_qualifying_offers');
});

for (const service of ['getTier', 'getEV', 'getSnapshotMetadata']) test(`${service} failures do not expose internals`, async () => {
  const s = setup({ [service]: () => { throw new Error('private credential and URL'); } }), res = await s.run();
  assert.equal(res.statusCode, 503); assert.ok(!JSON.stringify(res.body).includes('private credential'));
});

test('registered Express route enforces auth and freshness over HTTP without credentials or production imports', async t => {
  const s = setup(), app = express();
  registerSharpMoneyRoute(app, s.dependencies);
  const server = await new Promise(resolve => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/sharp-money`;
  assert.equal((await fetch(url)).status, 401);
  let res = await fetch(url, { headers: { Authorization: 'Bearer test' } });
  assert.equal(res.status, 200); assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal((await res.json()).data.length, 3);
  s.setNow(NOW + 300_000);
  res = await fetch(url, { headers: { Authorization: 'Bearer test' } });
  const stale = await res.json(); assert.equal(stale.status, 'stale'); assert.deepEqual(stale.data, []);
});

test('production app wires Sharp access and the private feed uses a five-second index TTL', () => {
  const source = readFileSync(new URL('./api.js', import.meta.url), 'utf8');
  assert.match(source, /import \{ registerSharpMoneyRoute \} from "\.\/sharp_money_route\.mjs"/);
  assert.match(source, /registerSharpMoneyRoute\(app, \{ getTier, getEV, getSnapshotMetadata, dev: DEV, sharpTier: TIER\.SHARP \}\)/);
  const cache = readFileSync(new URL('./cache.js', import.meta.url), 'utf8');
  assert.match(cache, /ttl:\s*file\s*=>\s*\[[^\]]*'sharp_money'[^\]]*\]\.includes\(file\)\s*\?\s*5000/);
});

test('Sharp Money accepts fourteen-minute exchange depth while the supporting quote stays fresh', async () => {
  for (const book of ['nv','kal','px']) {
    const s=setup(),payload=sharpMoneyFixture(NOW);
    const offer=payload.data[0].offers[0];
    offer.venues=[{...offer.venues[0],book,updated:iso(-840_000),expiresAt:iso(60_000)}];
    offer.expiresAt=iso(60_000);s.replace(encode(payload));
    const response=await s.run();assert.equal(response.statusCode,200);
    assert.equal(response.body.data[0].offers[0].venues[0].updated,iso(-840_000));
    s.setNow(NOW+60_000);assert.equal((await s.run()).body.data.length,0);
  }
});
