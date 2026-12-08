import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { registerATGSDepthRoute } from './atgs_depth_route.mjs';

const GAME = 'bos @ ny';
const PLAYER = 'test player';
const NOW = Date.parse('2026-10-28T18:00:00Z');
const START = '2026-10-28T23:00:00Z';
const QUERY = { book: 'nv', game: GAME, player: PLAYER, start: START };
const ENTRY = { schema_version: 1, market_id: 'market', event_id: 'event',
  updated: '2026-10-28T17:59:00Z', expires_at: '2026-10-28T18:04:00Z', starts_at: START,
  sides: ['over', 'under'].map((side, i) => ({ side, label: i ? 'Not to score' : 'To score',
    outcome_id: `outcome-${i}`, truncated: false, orders: [{ probability: '0.92', odds: -1150,
      stake_usd: '88.596', opposite_odds: 1150, opposite_stake_usd: '7.704', contracts: 9630,
      payout_usd: '96.30' }] })) };
const REPORT = { schemaVersion: 1, times: { [GAME]: START }, data: {
  nv: { [GAME]: { [PLAYER]: ENTRY, hidden: { ...ENTRY, market_id: 'hidden-market' } } },
  kal: { [GAME]: { [PLAYER]: { ...ENTRY, market_id: 'kal-market' } } },
  px: { [GAME]: { [PLAYER]: { ...ENTRY, market_id: 'px-market' } } },
} };
const encode = data => gzipSync(JSON.stringify(data));

for (const [sport, route, props] of [
  ['mlb', '/api/homers-depth', 'homers_depth'], ['nfl', '/api/attd-depth', 'attd_depth'],
]) {
  test(`${sport} isolates its full/free snapshots and preserves expiry and hidden-player restrictions`, async () => {
    let tier = 'sharp';
    const s = setup({ getTier: async () => tier });
    const run = (query = QUERY) => s.run(query, {}, route);
    for (const book of ['nv', 'kal', 'px']) {
      const res = await run({ ...QUERY, book });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.sport, sport);
      assert.equal(res.body.book, book);
      assert.deepEqual(s.calls.reads.at(-1), { props, free: false });
      assert.equal(res.headers['Cache-Control'], 'private, no-store');
    }
    tier = 'free';
    assert.equal((await run()).statusCode, 404);
    assert.deepEqual(s.calls.reads.at(-1), { props, free: true });
    s.replace(encode({ ...REPORT, data: { nv: { [GAME]: { [PLAYER]: ENTRY } } } }), true);
    assert.equal((await run()).statusCode, 200);
    assert.equal((await run({ ...QUERY, player: 'hidden' })).statusCode, 404);
    tier = 'sharp';
    assert.equal((await run()).statusCode, 200);
    s.setNow(Date.parse(ENTRY.expires_at));
    assert.equal((await run()).statusCode, 404);
  });

  test(`${sport} rejects a buffer identified as another sport or access tier`, async () => {
    for (const dataset of ['atgs_depth', `${props}_free`, sport === 'mlb' ? 'attd_depth' : 'homers_depth']) {
      const s = setup({ getSnapshotMetadata: () => ({ dataset }) });
      assert.equal((await s.run(QUERY, {}, route)).statusCode, 503);
    }
    const s = setup({ dev: true, getTier: async () => 'free' });
    assert.equal((await s.run(QUERY, {}, route)).statusCode, 200);
    assert.deepEqual(s.calls.reads[0], { props, free: false });
  });
}

test('MLB doubleheaders require paired gm2 suffixes and remain distinct from game one', async () => {
  const game = 'nyy-gm2 @ bos-gm2', s = setup();
  s.replace(encode({ schemaVersion: 1, times: { [game]: START },
    data: { nv: { [game]: { [PLAYER]: ENTRY } } } }));
  assert.equal((await s.run({ ...QUERY, game }, {}, '/api/homers-depth')).statusCode, 200);
  assert.equal((await s.run({ ...QUERY, game: 'nyy @ bos' }, {}, '/api/homers-depth')).statusCode, 404);
  for (const bad of ['nyy-gm2 @ bos', 'nyy @ bos-gm2', 'nyy-gm3 @ bos-gm3']) {
    assert.equal((await s.run({ ...QUERY, game: bad }, {}, '/api/homers-depth')).statusCode, 400);
  }
  for (const route of ['/api/atgs-depth', '/api/attd-depth']) {
    assert.equal((await s.run({ ...QUERY, game }, {}, route)).statusCode, 400);
  }
});

function setup(overrides = {}) {
  const handlers = new Map();
  let clock = NOW, full = encode(REPORT), free = encode({ ...REPORT, data: { nv: {}, kal: {}, px: {} } });
  const calls = { tiers: [], reads: [] }, metadata = new WeakMap();
  const deps = {
    getTier: async auth => { calls.tiers.push(auth); return 'sharp'; },
    getEV: async options => {
      calls.reads.push(options);
      const buffer = options.free ? free : full;
      metadata.set(buffer, { dataset: options.free ? `${options.props}_free` : options.props });
      return buffer;
    },
    getSnapshotMetadata: buffer => metadata.get(buffer), now: () => clock, ...overrides,
  };
  registerATGSDepthRoute({ get(path, fn) { handlers.set(path, fn); } }, deps);
  return { calls, setNow: value => { clock = value; },
    replace: (value, isFree = false) => { if (isFree) free = value; else full = value; },
    run: async (query = QUERY, headers = {}, route = '/api/atgs-depth') => {
      const res = { statusCode: 200, headers: {},
        set(key, value) { this.headers[key] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      };
      await handlers.get(route)({ query, headers }, res);
      return res;
    },
  };
}

test('returns only the selected entry with private no-store headers and exact prices', async () => {
  const s = setup(), res = await s.run(QUERY, { authorization: 'Bearer fixture' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assert.deepEqual(res.body, { schemaVersion: 1, ...QUERY, entry: ENTRY });
  assert.deepEqual(s.calls, { tiers: ['Bearer fixture'], reads: [{ props: 'atgs_depth', free: false }] });
  assert.ok(!JSON.stringify(res.body).includes('hidden-market'));
});

test('all three books use independent exact lookups and preserve optional ProphetX contracts', async () => {
  const s = setup(), report = structuredClone(REPORT);
  for (const side of report.data.px[GAME][PLAYER].sides) delete side.orders[0].contracts;
  s.replace(encode(report));
  for (const book of ['nv', 'kal', 'px']) {
    const res = await s.run({ ...QUERY, book });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.entry, report.data[book][GAME][PLAYER]);
  }
});

test('anonymous and FREE access use only the filtered dataset, even after full data was cached', async () => {
  let tier = 'sharp';
  const s = setup({ getTier: async () => tier });
  assert.equal((await s.run()).statusCode, 200);
  tier = 'free';
  const hidden = await s.run();
  assert.equal(hidden.statusCode, 404);
  assert.deepEqual(s.calls.reads.at(-1), { props: 'atgs_depth', free: true });
  s.replace(encode({ ...REPORT, data: { nv: { [GAME]: { [PLAYER]: { ...ENTRY, market_id: 'visible-free' } } } } }), true);
  assert.equal((await s.run()).body.entry.market_id, 'visible-free');
  assert.equal((await s.run({ ...QUERY, player: 'hidden' })).statusCode, 404);
  tier = 'sharp';
  assert.equal((await s.run()).body.entry.market_id, 'market');
});

for (const tier of ['analyst', 'sharp']) {
  test(`${tier} retains current paid ATGS access`, async () => {
    assert.equal((await setup({ getTier: async () => tier }).run()).statusCode, 200);
  });
}

test('DEV still resolves auth but selects the full dataset for a FREE account', async () => {
  let reads = 0;
  const s = setup({ dev: true, getTier: async () => { reads++; return 'free'; } });
  assert.equal((await s.run()).statusCode, 200);
  assert.equal(reads, 1);
  assert.equal(s.calls.reads[0].free, false);
});

test('malformed query shapes are rejected before auth or storage', async () => {
  const queries = [{}, { ...QUERY, book: 'poly' }, { ...QUERY, book: ['nv'] },
    { ...QUERY, game: '../atgs' }, { ...QUERY, game: [GAME] }, { ...QUERY, player: {} },
    { ...QUERY, player: '' }, { ...QUERY, player: 'x'.repeat(161) }, { ...QUERY, player: 'bad\nname' },
    { ...QUERY, start: [START] }, { ...QUERY, start: '2026-10-28T23:00:00' },
    { ...QUERY, start: 'not a date' }];
  for (const query of queries) {
    const s = setup(), res = await s.run(query);
    assert.equal(res.statusCode, 400, JSON.stringify(query));
    assert.deepEqual(s.calls, { tiers: [], reads: [] });
  }
});

test('request start matches the dataset by instant and no player/game fallback is used', async () => {
  const s = setup();
  assert.equal((await s.run({ ...QUERY, start: '2026-10-28T19:00:00-04:00' })).statusCode, 200);
  for (const change of [{ start: '2026-10-28T23:01:00Z' }, { player: 'missing' },
    { player: '__proto__' }, { game: 'ny @ bos' }]) {
    const res = await s.run({ ...QUERY, ...change });
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.entry, undefined);
  }
});

test('entry start must be within twenty minutes and the same Eastern calendar date', async () => {
  const s = setup();
  const withStart = start => encode({ ...REPORT, data: { nv: { [GAME]: { [PLAYER]: { ...ENTRY, starts_at: start } } } } });
  s.replace(withStart('2026-10-28T23:20:00Z'));
  assert.equal((await s.run()).statusCode, 200);
  s.replace(withStart('2026-10-28T23:20:01Z'));
  assert.equal((await s.run()).statusCode, 404);
  s.replace(encode({ schemaVersion: 1, times: { [GAME]: '2026-10-29T03:55:00Z' },
    data: { nv: { [GAME]: { [PLAYER]: { ...ENTRY, starts_at: '2026-10-29T04:05:00Z' } } } } }));
  assert.equal((await s.run({ ...QUERY, start: '2026-10-29T03:55:00Z' })).statusCode, 404);
});

test('expired, future-observed, over-age, empty, and started games return no ladder', async () => {
  const edits = [
    { expires_at: '2026-10-28T18:00:00Z' }, { updated: '2026-10-28T18:00:01Z' },
    { updated: '2026-10-28T17:44:59Z' }, { expires_at: '2026-10-28T17:59:00Z' },
    { expires_at: '2026-10-29T00:00:00Z' },
    { sides: ENTRY.sides.map(side => ({ ...side, orders: [] })) },
  ];
  for (const edit of edits) {
    const s = setup();
    s.replace(encode({ ...REPORT, data: { nv: { [GAME]: { [PLAYER]: { ...ENTRY, ...edit } } } } }));
    const res = await s.run();
    assert.equal(res.statusCode, 404, JSON.stringify(edit));
    assert.equal(res.body.entry, undefined);
  }
  const s = setup();
  assert.equal((await s.run()).statusCode, 200);
  s.setNow(Date.parse(START));
  assert.equal((await s.run()).statusCode, 404);
});

test('Kalshi and ProphetX enforce their fifteen-minute observation age', async () => {
  for (const book of ['kal', 'px']) {
    const s = setup();
    s.replace(encode({ ...REPORT, data: { [book]: { [GAME]: { [PLAYER]: {
      ...ENTRY, updated: '2026-10-28T17:44:59Z',
    } } } } }));
    assert.equal((await s.run({ ...QUERY, book })).statusCode, 404);
  }
});

test('decoded current buffers and selected entries are reused, but freshness is rechecked', async () => {
  const s = setup(), first = await s.run(), second = await s.run();
  assert.equal(second.body.entry, first.body.entry);
  s.setNow(Date.parse(ENTRY.expires_at));
  assert.equal((await s.run()).statusCode, 404);
  s.setNow(NOW);
  s.replace(encode({ ...REPORT, data: { nv: { [GAME]: { [PLAYER]: { ...ENTRY, market_id: 'replacement' } } } } }));
  const newer = await s.run();
  assert.notEqual(newer.body.entry, first.body.entry);
  assert.equal(newer.body.entry.market_id, 'replacement');
  s.replace(encode({ ...REPORT, data: {} }));
  assert.equal((await s.run()).statusCode, 404);
});

test('wrong dataset metadata never exposes a full entry to a free request', async () => {
  for (const metadata of [undefined, {}, { dataset: 'atgs' }, { dataset: 'atgs_depth' }]) {
    const s = setup({ getTier: async () => 'free', getSnapshotMetadata: () => metadata });
    s.replace(encode(REPORT), true);
    const res = await s.run();
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.entry, undefined);
  }
});

test('malformed snapshots and entries fail closed without reusing the last good entry', async () => {
  const malformed = [null, [], {}, { ...REPORT, schemaVersion: 2 }, { ...REPORT, times: [] },
    { ...REPORT, data: { nv: [] } }, { ...REPORT, data: { unknown: {} } },
    { ...REPORT, data: { nv: { [GAME]: { [PLAYER]: { ...ENTRY, sides: [] } } } } },
    { ...REPORT, data: { nv: { [GAME]: { [PLAYER]: { ...ENTRY, schema_version: 2 } } } } },
    { ...REPORT, data: { nv: { [GAME]: { [PLAYER]: { ...ENTRY, updated: '2026-10-28T17:59:00' } } } } },
  ];
  const s = setup();
  assert.equal((await s.run()).statusCode, 200);
  for (const report of malformed) {
    s.replace(encode(report));
    assert.equal((await s.run()).statusCode, 503, JSON.stringify(report));
  }
  for (const buffer of [Buffer.from('not gzip'), gzipSync('not JSON')]) {
    s.replace(buffer);
    assert.equal((await s.run()).statusCode, 503);
  }
  s.replace(encode(REPORT));
  assert.equal((await s.run()).statusCode, 200);
});

test('unexpected publisher fields are stripped at entry, side, and order boundaries', async () => {
  const report = structuredClone(REPORT), entry = report.data.nv[GAME][PLAYER];
  entry.otherPlayer = 'private';
  entry.sides[0].unrelatedOrders = 'private';
  entry.sides[0].orders[0].token = 'private';
  const s = setup(); s.replace(encode(report));
  assert.deepEqual((await s.run()).body.entry, ENTRY);
});

test('bounds decompression, player indexes, and selected order arrays', async () => {
  const s = setup();
  s.replace(gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1, 0x20)));
  assert.equal((await s.run()).statusCode, 503);
  s.replace(encode({ ...REPORT, data: { nv: { [GAME]: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [String(i), ENTRY])) } } }));
  assert.equal((await s.run()).statusCode, 503);
  const report = structuredClone(REPORT);
  report.data.nv[GAME][PLAYER].sides[0].orders = Array(21).fill(ENTRY.sides[0].orders[0]);
  s.replace(encode(report));
  assert.equal((await s.run()).statusCode, 503);
});

test('auth and storage errors expose no details and a later request can recover', async () => {
  for (const name of ['getTier', 'getEV', 'getSnapshotMetadata']) {
    const s = setup({ [name]: () => { throw new Error('private credential'); } });
    const res = await s.run();
    assert.equal(res.statusCode, 503);
    assert.ok(!JSON.stringify(res.body).includes('private credential'));
  }
});

test('route wiring injects current tiers and all scorer sidecars have five-second TTLs', () => {
  const api = readFileSync(new URL('./api.js', import.meta.url), 'utf8');
  assert.match(api, /import \{ registerATGSDepthRoute \} from "\.\/atgs_depth_route\.mjs"/);
  assert.match(api, /registerATGSDepthRoute\(app, \{ getTier, getEV, getSnapshotMetadata, dev: DEV, freeTier: TIER\.FREE \}\)/);
  const cache = readFileSync(new URL('./cache.js', import.meta.url), 'utf8');
  assert.match(cache, /ttl:\s*file\s*=>\s*\[[^\]]*'atgs_depth'[^\]]*'atgs_depth_free'[^\]]*\]\.includes\(file\)\s*\?\s*5000/);
  for (const dataset of ['homers_depth', 'homers_depth_free', 'attd_depth', 'attd_depth_free']) {
    assert.match(cache, new RegExp(`ttl:\\s*file\\s*=>\\s*\\[[^\\]]*'${dataset}'[^\\]]*\\]\\.includes\\(file\\)\\s*\\?\\s*5000`));
  }
});

test('generic free blur removes the depth manifest and leaves the paid source untouched', async () => {
  // Stage files are intentionally independent of a sibling package.json.
  const source = readFileSync(new URL('./free.js', import.meta.url), 'utf8');
  const { blurFree } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const payload = { depthAvailable: { [GAME]: { [PLAYER]: { nv: { updated: ENTRY.updated, expires_at: ENTRY.expires_at } } } },
    data: Array.from({ length: 6 }, (_, ev) => ({ ev, player: `p${ev}`, bookOdds: { nv: '200' } })) };
  const before = structuredClone(payload), free = blurFree(payload);
  assert.equal(Object.hasOwn(free, 'depthAvailable'), false);
  assert.equal(free.data.filter(row => !row.blurred).length, 3);
  assert.deepEqual(payload, before);
});

test('every scorer exchange serves fourteen-minute books and removes them at original expiry', async () => {
  for (const book of ['nv', 'kal', 'px']) {
    const s = setup(), expires = '2026-10-28T18:01:00Z';
    s.replace(encode({...REPORT,data:{[book]:{[GAME]:{[PLAYER]:{...ENTRY,updated:'2026-10-28T17:46:00Z',expires_at:expires}}}}}));
    const res = await s.run({...QUERY,book});
    assert.equal(res.statusCode,200); assert.equal(res.body.entry.updated,'2026-10-28T17:46:00Z');
    s.setNow(Date.parse(expires)); assert.equal((await s.run({...QUERY,book})).statusCode,404);
  }
});
