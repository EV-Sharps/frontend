import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { registerMainDepthRoute } from './main_depth_route.mjs';

const NOW = Date.parse('2026-10-28T18:00:00Z');
const START = '2026-10-28T23:00:00Z';
const GAME = 'bos @ ny';
const QUERY = { sport: 'nhl', book: 'nv', game: GAME, prop: 'spread', line: '-1.5', start: START };
const ENTRY = { schema_version: 1, market_id: 'market', event_id: 'event', prop: 'spread', line: '-1.5',
  updated: '2026-10-28T17:59:00Z', expires_at: '2026-10-28T18:04:00Z', starts_at: START,
  sides: ['away', 'home'].map((side, i) => ({ side, label: i ? 'NY +1.5' : 'BOS -1.5',
    outcome_id: `outcome-${i}`, truncated: false, orders: [{ probability: '0.92', odds: -1150,
      stake_usd: '88.596', opposite_odds: 1150, opposite_stake_usd: '7.704', contracts: 9630,
      payout_usd: '96.30' }] })) };
const REPORT = { schemaVersion: 1, sport: 'nhl', times: { [GAME]: START }, data: Object.fromEntries(
  ['nv', 'kal', 'px'].map(book => [book, { [GAME]: { spread: { '-1.5': { ...structuredClone(ENTRY), market_id: `${book}-market` },
    '1.5': { ...structuredClone(ENTRY), line: '1.5', market_id: 'hidden-market' } } } }])) };
const encode = data => gzipSync(JSON.stringify(data));

function setup(overrides = {}) {
  let handler, clock = NOW, buffer = encode(REPORT);
  const calls = { tiers: [], reads: [] }, metadata = new WeakMap();
  registerMainDepthRoute({ get(path, fn) { assert.equal(path, '/api/main-depth'); handler = fn; } }, {
    getTier: async auth => { calls.tiers.push(auth); return 'sharp'; },
    getEV: async options => { calls.reads.push(options); metadata.set(buffer, { dataset: options.props }); return buffer; },
    getSnapshotMetadata: data => metadata.get(data), now: () => clock, ...overrides,
  });
  return { calls, replace: value => { buffer = value; }, setNow: value => { clock = value; },
    run: async (query = QUERY, headers = { authorization: 'Bearer fixture' }) => {
      const res = { statusCode: 200, headers: {},
        set(key, value) { this.headers[key] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; } };
      await handler({ query, headers }, res);
      return res;
    },
  };
}

function mutateEntry(change, book = 'nv') {
  const data = structuredClone(REPORT);
  change(data.data[book][GAME].spread['-1.5']);
  return data;
}

test('returns only the requested full main entry with no-store and original numeric precision', async () => {
  const s = setup(), res = await s.run();
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assert.deepEqual(res.body, { schemaVersion: 1, ...QUERY, entry: REPORT.data.nv[GAME].spread['-1.5'] });
  assert.deepEqual(s.calls, { tiers: ['Bearer fixture'], reads: [{ props: 'nhl_main_depth' }] });
  assert.ok(!JSON.stringify(res.body).includes('hidden-market'));
});

test('all sports and venues use their own explicitly named dataset', async () => {
  for (const sport of ['nhl', 'nba', 'nfl', 'mlb', 'ncaaf', 'wnba']) {
    const s = setup();
    s.replace(encode({ ...REPORT, sport }));
    for (const book of ['nv', 'kal', 'px']) {
      const res = await s.run({ ...QUERY, sport, book });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.entry.market_id, `${book}-market`);
      assert.deepEqual(s.calls.reads.at(-1), { props: `${sport}_main_depth` });
    }
  }
});

test('Sharp-only access is enforced before storage even if an authorized result was cached', async () => {
  let tier = 'sharp';
  const s = setup({ getTier: async () => tier });
  assert.equal((await s.run()).statusCode, 200);
  assert.equal((await s.run(QUERY, {})).statusCode, 401);
  for (const value of ['free', 'analyst', undefined]) {
    tier = value;
    const res = await s.run();
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.entry, undefined);
  }
  assert.equal(s.calls.reads.length, 1);
  for (const options of [{ dev: true }, { trial: true }]) {
    const local = setup({ ...options, getTier: async () => 'free' });
    assert.equal((await local.run(QUERY, {})).statusCode, 200);
    assert.deepEqual(local.calls.reads, [{ props: 'nhl_main_depth' }]);
  }
});

test('query shapes cannot select unknown datasets, inherited keys, or invalid handicap values', async () => {
  const changes = [null, {}, { sport: 'soccer' }, { sport: ['nhl'] }, { book: 'poly' }, { book: {} },
    { prop: '1p_total' }, { prop: '__proto__' }, { prop: ['total'] }, { game: '../../x' }, { game: [GAME] },
    { game: 'bos @ bos' }, { line: [] }, { line: 1.5 }, { line: 'NaN' }, { line: '1e2' },
    { line: '10001' }, { line: ' 1.5' }, { line: '1.0000001' }, { line: '__proto__' },
    { prop: 'ml', line: '0' }, { prop: 'total', line: '-1' }, { start: '2026-10-28' },
    { start: START.slice(0, -1) }, { start: [START] }];
  for (const change of changes) {
    const s = setup(), query = change === null || Object.keys(change).length === 0 ? change : { ...QUERY, ...change };
    assert.equal((await s.run(query)).statusCode, 400, JSON.stringify(change));
    assert.deepEqual(s.calls, { tiers: [], reads: [] });
  }
});

test('canonical line lookup preserves the AWAY spread and never selects its inverse', async () => {
  const s = setup();
  const res = await s.run({ ...QUERY, line: '-1.500' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.line, '-1.5');
  assert.equal(res.body.entry.sides[0].side, 'away');
  assert.equal((await s.run({ ...QUERY, line: '+1.50' })).body.entry.market_id, 'hidden-market');
  assert.equal((await s.run({ ...QUERY, line: '-2.5' })).statusCode, 404);
});

test('all five full-game markets preserve correct side orientation and optional contracts', async () => {
  for (const prop of ['ml', 'spread', 'total', 'away_total', 'home_total']) {
    const line = prop === 'ml' ? '0.5' : prop === 'spread' ? '0' : '3.5';
    const entry = { ...structuredClone(ENTRY), prop, line };
    entry.sides.forEach((side, index) => {
      side.side = ['ml', 'spread'].includes(prop) ? ['away', 'home'][index] : ['over', 'under'][index];
      delete side.orders[0].contracts;
    });
    const s = setup();
    s.replace(encode({ ...REPORT, data: { px: { [GAME]: { [prop]: { [line]: entry } } } } }));
    const res = await s.run({ ...QUERY, book: 'px', prop, line: prop === 'spread' ? '-0.0' : line });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.entry, entry);
  }
});

test('metadata and payload sport must both match; missing snapshots never fall back to free or main feeds', async () => {
  for (const dataset of ['nhl_main', 'nhl_main_depth_free', 'nfl_main_depth', undefined]) {
    const s = setup({ getSnapshotMetadata: () => ({ dataset }) });
    assert.equal((await s.run()).statusCode, 503);
    assert.equal(s.calls.reads.length, 1);
  }
  for (const value of [undefined, 'x', Buffer.from('x'), encode([]), encode({ ...REPORT, sport: 'nba' }),
    encode({ ...REPORT, schemaVersion: '1' }), encode({ ...REPORT, times: [] })]) {
    const s = setup(); s.replace(value);
    assert.equal((await s.run()).statusCode, 503);
  }
});

test('exact requested schedule identity is required and cached quotes expire on each request', async () => {
  const s = setup();
  assert.equal((await s.run({ ...QUERY, start: '2026-10-28T19:00:00-04:00' })).statusCode, 200);
  for (const change of [{ start: '2026-10-28T23:01:00Z' }, { game: 'ny @ bos' }, { game: 'phi @ ny' }]) {
    assert.equal((await s.run({ ...QUERY, ...change })).statusCode, 404);
  }
  s.setNow(Date.parse(ENTRY.expires_at));
  assert.equal((await s.run()).statusCode, 404);
  s.setNow(Date.parse(START));
  assert.equal((await s.run()).statusCode, 404);
});

test('entry time boundaries reject future observations, stale depth, kickoff and invalid expiry', async () => {
  for (const book of ['nv', 'kal', 'px']) {
    for (const change of [
      { updated: '2026-10-28T18:00:01Z' }, { updated: '2026-10-28T17:44:59Z' },
      { expires_at: '2026-10-28T18:00:00Z' }, { expires_at: '2026-10-28T17:58:00Z' },
      { expires_at: '2026-10-29T00:00:00Z' }, { starts_at: '2026-10-28T18:00:00Z' },
      { starts_at: '2026-10-28T23:20:01Z' },
    ]) {
      const s = setup(); s.replace(encode(mutateEntry(entry => Object.assign(entry, change), book)));
      assert.equal((await s.run({ ...QUERY, book })).statusCode, 404, `${book} ${JSON.stringify(change)}`);
    }
  }
  const s = setup();
  s.replace(encode(mutateEntry(entry => { entry.starts_at = '2026-10-28T23:20:00Z'; })));
  assert.equal((await s.run()).statusCode, 200);
});

test('same Eastern day is required across midnight even within twenty minutes', async () => {
  const start = '2026-10-29T03:59:00Z', s = setup();
  const data = mutateEntry(entry => { entry.starts_at = '2026-10-29T04:01:00Z'; });
  data.times[GAME] = start;
  s.replace(encode(data));
  assert.equal((await s.run({ ...QUERY, start })).statusCode, 404);
});

test('MLB doubleheaders remain separate and college team keys are supported', async () => {
  for (const [sport, game] of [['mlb', 'nyy-gm2 @ bos-gm2'], ['ncaaf', 'new haven @ alabama']]) {
    const s = setup(); s.replace(encode({ ...REPORT, sport, times: { [game]: START },
      data: { nv: { [game]: REPORT.data.nv[GAME] } } }));
    assert.equal((await s.run({ ...QUERY, sport, game })).statusCode, 200);
    assert.equal((await s.run({ ...QUERY, sport })).statusCode, 404);
  }
  for (const [sport, game] of [['mlb', 'nyy-gm2 @ bos'], ['nhl', 'bos-gm2 @ ny-gm2'], ['mlb', 'nyy-gm3 @ bos-gm3']]) {
    assert.equal((await setup().run({ ...QUERY, sport, game })).statusCode, 400);
  }
});

test('malformed selected entries fail closed without poisoning unrelated valid selections', async () => {
  for (const change of [entry => { entry.schema_version = '1'; }, entry => { entry.prop = 'total'; },
    entry => { entry.line = '1.5'; }, entry => { entry.market_id = {}; },
    entry => { entry.sides[0].side = 'over'; }, entry => { entry.sides[1].side = 'away'; },
    entry => { entry.sides[0].orders[0].probability = '1'; }, entry => { entry.sides[0].orders[0].odds = 99; },
    entry => { entry.sides[0].orders[0].stake_usd = '-1'; }, entry => { entry.sides[0].orders[0].contracts = null; },
    entry => { entry.sides[0].orders[0].opposite_stake_usd = 'Infinity'; },
    entry => { entry.sides[0].orders = new Array(21).fill(entry.sides[0].orders[0]); },
  ]) {
    const s = setup(); s.replace(encode(mutateEntry(change)));
    assert.equal((await s.run()).statusCode, 503);
    assert.equal((await s.run({ ...QUERY, line: '1.5' })).statusCode, 200);
  }
});

test('empty books are unavailable; venue order caps and only allowlisted fields are exposed', async () => {
  const s = setup(); s.replace(encode(mutateEntry(entry => entry.sides.forEach(side => { side.orders = []; }))));
  assert.equal((await s.run()).statusCode, 404);
  for (const book of ['kal', 'px']) {
    for (const [count, expected] of [[100, 200], [101, 503]]) {
      const data = mutateEntry(entry => {
        entry.secret = 'hidden';
        entry.sides[0].orders = new Array(count).fill({ ...entry.sides[0].orders[0], secret: 'hidden' });
      }, book);
      s.replace(encode(data));
      const res = await s.run({ ...QUERY, book });
      assert.equal(res.statusCode, expected);
      assert.ok(!JSON.stringify(res.body).includes('hidden'));
    }
  }
});

test('replacing the snapshot discards prior parsed entries; missing market does not return cached prices', async () => {
  const s = setup(); assert.equal((await s.run()).statusCode, 200);
  s.replace(encode({ ...REPORT, data: { nv: {} } }));
  assert.equal((await s.run()).statusCode, 404);
  s.replace(encode(mutateEntry(entry => { entry.market_id = 'replacement'; })));
  assert.equal((await s.run()).body.entry.market_id, 'replacement');
});

test('bounded decoding rejects oversized compressed inputs and decompression bombs', async () => {
  const s = setup();
  s.replace(Buffer.alloc(16 * 1024 * 1024 + 1));
  assert.equal((await s.run()).statusCode, 503);
  s.replace(gzipSync(' '.repeat(64 * 1024 * 1024 + 1)));
  assert.equal((await s.run()).statusCode, 503);
});

test('storage and auth failures expose no internal errors', async () => {
  for (const overrides of [{ getTier: async () => { throw new Error('private credential'); } },
    { getEV: async () => { throw new Error('private credential'); } }]) {
    const res = await setup(overrides).run();
    assert.equal(res.statusCode, 503);
    assert.ok(!JSON.stringify(res.body).includes('private credential'));
  }
});

test('production registers the main route with Sharp, DEV and TRIAL policy and fast snapshot checks', () => {
  const api = readFileSync(new URL('./api.js', import.meta.url), 'utf8');
  assert.match(api, /registerMainDepthRoute\(app,\s*\{[^}]*getTier[^}]*getEV[^}]*getSnapshotMetadata[^}]*dev:\s*DEV[^}]*trial:\s*TRIAL[^}]*sharpTier:\s*TIER\.SHARP/);
  const cache = readFileSync(new URL('./cache.js', import.meta.url), 'utf8');
  for (const sport of ['nhl', 'nba', 'nfl', 'mlb', 'ncaaf', 'wnba']) assert.ok(cache.includes(`'${sport}_main_depth'`));
});

test('every main exchange serves fourteen-minute books and removes them at original expiry', async () => {
  for (const book of ['nv', 'kal', 'px']) {
    const s = setup(), expires = '2026-10-28T18:01:00Z';
    s.replace(encode(mutateEntry(e => Object.assign(e,{updated:'2026-10-28T17:46:00Z',expires_at:expires}),book)));
    assert.equal((await s.run({...QUERY,book})).statusCode,200);
    s.setNow(Date.parse(expires)); assert.equal((await s.run({...QUERY,book})).statusCode,404);
  }
});
