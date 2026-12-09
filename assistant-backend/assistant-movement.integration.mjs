// Run against the adjacent API checkout to verify parity with its actual engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import * as movement from '../../api/line_movement.mjs';
import { MOVEMENT_SPORTS, MOVEMENT_WINDOWS } from './assistant-datasets.mjs';
import { createAssistantDataService } from './assistant-data.mjs';
import { createAssistantTools } from './assistant-tools.mjs';
import { registerAssistantRoutes } from './assistant-route.mjs';

const NOW = Date.parse('2026-12-06T01:30:00Z'), iso = ms => new Date(ms).toISOString();
const id = n => n.toString(16).padStart(24, '0');
const args = { sport: 'nhl', window: '6h', reference: 'consensus', side: 0, direction: 'all', limit: 10 };
const access = { tier: 'sharp' };
function selection(n, overrides = {}, first = [100, -120], last = [-130, 110]) {
  return { id: id(n), game: 'DAL @ VAN', player: `Player ${n}`, prop: 'atgs', handicap: '0.5',
    start: iso(NOW + 6 * 3600000), side_labels: ['Over', 'Under'], last_seen: (NOW - 5 * 60000) / 1000,
    points: [[(NOW - 2 * 3600000) / 1000, { dk: first, fd: first }],
      [(NOW - 5 * 60000) / 1000, { dk: last, fd: last }]], ...overrides };
}
function report(rows = [selection(1), selection(2, {}, [-200, 170], [160, -190])]) {
  return { version: 1, sport: 'nhl', day: '2026-12-05', updated: iso(NOW), interval_minutes: 30,
    series: Object.fromEntries(rows.map(row => [row.id, row])) };
}
function fixture(payload = report(), engine = movement) {
  let time = NOW, blob, info, reads = 0;
  const publish = (value, version = iso(NOW), dataset = 'line_movement_nhl') => {
    blob = gzipSync(JSON.stringify(value)); info = { dataset, version };
  };
  publish(payload);
  const deps = { getEV: async request => { reads++; assert.equal(request.props, 'line_movement_nhl'); return blob; },
    getSnapshotMetadata: () => info, movement: engine };
  return { deps, data: createAssistantDataService({ ...deps, now: () => time }), publish,
    time: value => { time = value; }, reads: () => reads };
}

test('movement allowlists agree with the existing page engine', () => {
  assert.deepEqual(MOVEMENT_SPORTS, movement.SPORTS);
  assert.deepEqual(MOVEMENT_WINDOWS, movement.WINDOWS);
});

test('biggest moves match the page ranking and omit started, stale, one-sided and zero moves', async () => {
  const raw = report([selection(1), selection(2, {}, [-200, 170], [160, -190]),
    selection(3, { start: iso(NOW - 1) }),
    selection(4, { last_seen: (NOW - 70 * 60000) / 1000,
      points: [[(NOW - 120 * 60000) / 1000, { dk: [100, -120], fd: [100, -120] }],
        [(NOW - 70 * 60000) / 1000, { dk: [-130, 110], fd: [-130, 110] }]] }),
    selection(5, {}, [200, null], [100, null]), selection(6, {}, [100, -120], [100, -120]),
    selection(7, { handicap: '1.5' }), selection(8, { handicap: '2.5' })]);
  const f = fixture(raw), actual = await f.data.biggestMoves(args, access);
  const page = movement.movementResponse(movement.prepareMovement(raw, 'nhl'), movement.movementQuery({ sport: 'nhl' }), NOW);
  const expected = page.rows.filter(row => row.status === 'ok' && row.change_pp);
  assert.deepEqual(actual.rows.map(row => row.id), expected.map(row => row.id));
  assert.deepEqual(actual.rows.map(row => row.id), [id(2), id(1), id(7)]);
  actual.rows.forEach((row, index) => {
    assert.equal(row.change_percentage_points, Math.round(expected[index].change_pp * 100) / 100);
    assert.equal(row.current_fair_odds, expected[index].current_fair);
    assert.equal(row.side, 'Over');
    assert.equal(row.capture_age_minutes, 5);
    assert.deepEqual(row.reference_books, ['dk', 'fd']);
  });
  assert.equal(actual.devig_method, 'mult');
  assert.equal(actual.rows[0].direction, 'drifting');
  assert.equal(actual.rows[1].direction, 'shortening');
  assert.equal(actual.capture_interval_minutes, 30);
  assert.ok(!JSON.stringify(actual).includes('"points":'));
});

test('side, direction, market, search, game and named reference filters retain page semantics', async () => {
  const lone = selection(3, { player: 'José Test', prop: 'sog', handicap: '2.5', game: 'NYR @ BOS',
    points: [[(NOW - 2 * 3600000) / 1000, { pn: [100, -120] }], [(NOW - 5 * 60000) / 1000, { pn: [-130, 110] }]] });
  const f = fixture(report([selection(1), selection(2, {}, [-200, 170], [160, -190]), lone]));
  assert.deepEqual((await f.data.biggestMoves({ ...args, direction: 'shortening' }, access)).rows.map(row => row.id), [id(1)]);
  const under = await f.data.biggestMoves({ ...args, side: 1, direction: 'shortening' }, access);
  assert.equal(under.rows[0].id, id(2)); assert.equal(under.rows[0].side, 'Under');
  const single = await f.data.biggestMoves({ ...args, reference: 'pn', prop: 'shots on goal', search: 'jose', game: 'nyr @ bos' }, access);
  assert.equal(single.rows.length, 1); assert.deepEqual(single.rows[0].reference_books, ['pn']);
  assert.equal((await f.data.biggestMoves({ ...args, prop: 'sog' }, access)).rows.length, 0);
  assert.equal((await f.data.biggestMoves({ ...args, game: 'unknown @ game' }, access)).rows.length, 0);
});

test('cached movement rechecks start times, quote age and Eastern midnight without a new build', async () => {
  const f = fixture(report([selection(1, { start: iso(NOW + 30000) }), selection(2)]));
  assert.equal((await f.data.biggestMoves(args, access)).rows.length, 2);
  f.time(NOW + 30000);
  assert.equal((await f.data.biggestMoves(args, access)).rows.length, 1);
  f.time(NOW + 55 * 60000);
  assert.equal((await f.data.biggestMoves(args, access)).rows.length, 1);
  f.time(NOW + 55 * 60000 + 1);
  assert.equal((await f.data.biggestMoves(args, access)).rows.length, 0);
  f.time(Date.parse('2026-12-06T05:00:00Z'));
  const nextDay = await f.data.biggestMoves(args, access);
  assert.equal(nextDay.status, 'awaiting_today'); assert.equal(nextDay.rows.length, 0);
  assert.equal(f.data.stats().snapshots.decodes, 1);
});

test('movement windows retain carried baselines and original capture timestamps', async () => {
  const f = fixture(report([selection(1)]));
  const hourly = await f.data.biggestMoves({ ...args, window: '1h' }, access);
  assert.equal(hourly.window, '1h'); assert.equal(hourly.window_start, iso(NOW - 3600000));
  assert.equal(hourly.rows[0].baseline_carried, true);
  assert.equal(hourly.rows[0].baseline_at, iso(NOW - 3600000));
  assert.equal(hourly.rows[0].baseline_observed_at, iso(NOW - 2 * 3600000));
  const today = await f.data.biggestMoves({ ...args, window: 'today' }, access);
  assert.equal(today.rows[0].baseline_carried, false);
  assert.equal(today.rows[0].baseline_at, iso(NOW - 2 * 3600000));
});

test('concurrent movement readers share preparation and a new build replaces it', async () => {
  let preparations = 0;
  const f = fixture(report(), { ...movement, prepareMovement: (...args) => { preparations++; return movement.prepareMovement(...args); } });
  const values = await Promise.all(Array.from({ length: 100 }, () => f.data.biggestMoves(args, access)));
  assert.ok(values.every(value => value.rows.length === 2)); assert.equal(f.reads(), 1); assert.equal(preparations, 1);
  values[0].rows[0].reference_books.push('fake');
  assert.ok(!(await f.data.biggestMoves(args, access)).rows[0].reference_books.includes('fake'));
  f.publish(report([selection(1)]), iso(NOW + 1));
  assert.equal((await f.data.biggestMoves(args, access)).rows.length, 1); assert.equal(preparations, 2);
});

test('movement requires Sharp access, validated filters and the correct sport snapshot', async () => {
  const f = fixture();
  await assert.rejects(() => f.data.biggestMoves(args, { tier: 'free' }), /not available/);
  await assert.rejects(() => f.data.biggestMoves({ ...args, sport: '../private' }, access));
  await assert.rejects(() => f.data.biggestMoves({ ...args, window: '48h' }, access));
  assert.equal(f.reads(), 0);
  f.publish(report(), iso(NOW), 'line_movement_nba');
  await assert.rejects(() => f.data.biggestMoves(args, access), /snapshot/);
  f.publish({ ...report(), sport: 'nba' });
  await assert.rejects(() => f.data.biggestMoves(args, access), /snapshot/);
});

test('real MCP movement tool returns compact results and links to matching Movement filters', async () => {
  const f = fixture();
  const tools = await createAssistantTools({ tier: 'sharp', site: 'http://localhost:3000',
    readOdds: async () => ({}), readPresets: async () => ({}),
    queryRecommendations: async () => ({}), queryDevigResults: async () => ({}),
    queryMovement: args => f.data.biggestMoves(args, access) });
  try {
    assert.equal(tools.definitions.length, 9);
    const result = await tools.call('search_biggest_moves', { sport: 'nhl', window: '1h', direction: 'drifting', prop: 'atgs', search: 'Player', game: 'DAL @ VAN' });
    assert.equal(result.rows.length, 1); assert.equal(result.rows[0].direction, 'drifting');
    const url = new URL(result.source.url);
    assert.equal(url.pathname, '/movement.html');
    for (const [key, value] of Object.entries({ sport: 'nhl', window: '1h', direction: 'drifting', props: 'atgs', reference: 'consensus', side: '0', query: 'Player', games: 'DAL @ VAN' })) assert.equal(url.searchParams.get(key), value);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 5000);
  } finally { await tools.close(); }
});

test('chat route wires the real movement engine into the model tool round trip', async () => {
  const f = fixture(), routes = new Map(); let calls = 0;
  const app = { get: (path, ...handlers) => routes.set(path, handlers.at(-1)), post: (path, ...handlers) => routes.set(path, handlers.at(-1)) };
  // Feed timestamps follow the route's real clock for this end-to-end wiring check.
  const offset = Date.now() - NOW, raw = report();
  raw.updated = iso(Date.now()); raw.day = movement.easternDay();
  for (const series of Object.values(raw.series)) {
    series.start = iso(Date.parse(series.start) + offset); series.last_seen += Math.floor(offset / 1000);
    series.points.forEach(point => { point[0] += Math.floor(offset / 1000); });
  }
  f.publish(raw);
  registerAssistantRoutes(app, { ...f.deps, site: 'http://localhost:3000', json: () => () => {},
    env: { NODE_ENV: 'development', ASSISTANT_ENABLED: 'true', OPENAI_API_KEY: 'test-only', ASSISTANT_USAGE_FILE: 'unused', ASSISTANT_ACCESS_MODE: 'admin' },
    reserveBudget: async () => ({ remaining_today: 19 }),
    fetchImpl: async (_url, request) => {
      const body = JSON.parse(request.body); calls++;
      if (calls === 1) {
        assert.ok(body.tools.some(tool => tool.name === 'search_biggest_moves'));
        return Response.json({ output: [{ type: 'function_call', name: 'search_biggest_moves', call_id: 'movement-1', arguments: '{"sport":"nhl"}' }] });
      }
      const output = JSON.parse(body.input.find(item => item.type === 'function_call_output').output);
      assert.ok(Array.isArray(output.rows)); assert.equal(output.devig_method, 'mult');
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Movement checked.' }] }] });
    } });
  const res = new EventEmitter(); res.set = () => res; res.status = code => { res.statusCode = code; return res; };
  res.json = value => { res.body = value; res.writableEnded = true; return res; };
  await routes.get('/api/assistant/chat')({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:5001', origin: 'http://localhost:3000' },
    body: { messages: [{ role: 'user', content: 'Biggest NHL moves?' }] } }, res);
  assert.equal(res.body.answer, 'Movement checked.'); assert.equal(calls, 2);
  assert.equal(new URL(res.body.sources[0].url).pathname, '/movement.html');
});
