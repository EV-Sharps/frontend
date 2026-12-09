import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import * as movement from '../../api/line_movement.mjs';
import { createAssistantDataService } from './assistant-data.mjs';
import { createAssistantMcpServer, createAssistantTools } from './assistant-tools.mjs';
import { registerAssistantRoutes } from './assistant-route.mjs';
import { priceHistorySvg, renderPriceHistoryChart } from './assistant-price-chart.mjs';

const NOW = Date.parse('2026-12-08T22:00:00Z'), iso = value => new Date(value).toISOString();
const id = n => n.toString(16).padStart(24, '0');
const access = { tier: 'sharp' };
function selection(n, overrides = {}) {
  return { id: id(n), event_id: `event-${n}`, game: 'BOS @ NYK', player: 'Example Player', prop: 'pts', handicap: '24.5',
    start: iso(NOW + 3600000), side_labels: ['Over', 'Under'], last_seen: NOW / 1000,
    points: [[(NOW - 3 * 3600000) / 1000, { dk: [110, -130], fd: [115, -135] }],
      [(NOW - 2 * 3600000) / 1000, { dk: null }],
      [(NOW - 3600000) / 1000, { dk: [-120, 100], fd: [-115, -105] }]], ...overrides };
}
function fixture(rows = [selection(1)], sport = 'nba', day = '2026-12-08') {
  let time = NOW, reads = 0;
  const payload = { version: 1, sport, day, updated: iso(NOW), interval_minutes: 30,
    series: Object.fromEntries(rows.map(row => [row.id, row])) };
  const blob = gzipSync(JSON.stringify(payload));
  const data = createAssistantDataService({ movement, now: () => time,
    getEV: async request => { reads++; assert.equal(request.props, `line_movement_${sport}`); return blob; },
    getSnapshotMetadata: () => ({ dataset: `line_movement_${sport}`, version: iso(NOW) }) });
  return { data, payload, reads: () => reads, time: value => { time = value; } };
}
const detail = (extra = {}) => ({ sport: 'nba', id: id(1), side: 0, window: 'today', ...extra });
test('history discovery includes main markets, filters before pagination, and keeps event/line identities', async () => {
  const rows = Array.from({ length: 205 }, (_, n) => selection(n + 1));
  rows.push(selection(300, { player: '', prop: 'spread', handicap: '-3.5', side_labels: ['BOS', 'NYK'] }),
    selection(301, { player: '', prop: 'spread', handicap: '-4.5', side_labels: ['BOS', 'NYK'] }),
    selection(302, { player: '', prop: 'ml', handicap: '', side_labels: ['BOS', 'NYK'] }));
  const f = fixture(rows);
  const main = await f.data.searchMarketHistory({ sport: 'nba', scope: 'main', limit: 1 }, access);
  assert.equal(main.total_matches, 3); assert.equal(main.rows.length, 1); assert.equal(main.next_offset, 1);
  const spreads = await f.data.searchMarketHistory({ sport: 'nba', scope: 'main', market: 'spread' }, access);
  assert.deepEqual(spreads.rows.map(row => row.id).sort(), [id(300), id(301)]);
  assert.deepEqual(spreads.rows.find(row => row.id === id(300)).lines_by_side, [-3.5, 3.5]);
  const ml = await f.data.searchMarketHistory({ sport: 'nba', scope: 'main', market: 'moneyline' }, access);
  assert.equal(ml.rows[0].market, 'ml'); assert.equal(ml.rows[0].lines_by_side[0], null);
  const props = await f.data.searchMarketHistory({ sport: 'nba', scope: 'player_props', search: 'example' }, access);
  assert.equal(props.total_matches, 205); assert.equal(props.rows.every(row => row.player), true);
  assert.equal(f.data.stats().snapshots.decodes, 1);
});
test('NHL 2+ history is discovered and graphed independently of the standard ATGS line', async () => {
  const rows = [selection(1, { prop: 'atgs', handicap: '0.5' }),
    selection(2, { prop: 'atgs', handicap: '1.5',
      points: [[(NOW - 3600000) / 1000, { dk: [2000, null], fd: [1800, null] }],
        [NOW / 1000, { dk: [1600, null], fd: [1700, null] }]] })];
  const f = fixture(rows, 'nhl');
  const found = await f.data.searchMarketHistory({ sport: 'nhl', market: 'atgs', search: 'example', window: 'today' }, access);
  assert.equal(found.total_matches, 2);
  const two = found.rows.find(row => row.lines_by_side[0] === 1.5);
  assert.equal(two.id, id(2));
  const chart = await f.data.priceHistory({ sport: 'nhl', id: two.id, side: 0, window: 'today' }, access);
  assert.equal(chart.selection.line, 1.5);
  assert.equal(chart.summaries.dk.first_price, 2000);
  assert.equal(chart.summaries.dk.last_price, 1600);
  assert.ok(priceHistorySvg(chart, chart.chart_points).includes('1.5'));
  const standard = await f.data.priceHistory({ sport: 'nhl', id: id(1), side: 0, window: 'today' }, access);
  assert.equal(standard.selection.line, 0.5);
  assert.equal(standard.summaries.dk.first_price, 110);
});

test('raw history exactly matches Movement chart prices, quote withdrawals and carried timestamps', async () => {
  const f = fixture();
  const full = await f.data.priceHistory(detail({ books: ['dk', 'fd'] }), access);
  const page = movement.movementResponse(movement.prepareMovement(f.payload, 'nba'),
    movement.movementQuery({ sport: 'nba', id: id(1), side: '0', window: 'today' }), NOW);
  assert.deepEqual(full.chart_points.map(point => point.prices), page.points.map(point => point.prices));
  assert.equal(full.chart_points[1].prices.dk, null);
  assert.equal(full.chart_points[1].prices.fd, 115);
  assert.equal(full.summaries.dk.first_price, 110); assert.equal(full.summaries.dk.last_price, -120);
  const windowed = await f.data.priceHistory(detail({ window: '1h' }), access);
  assert.equal(windowed.points[0].carried, false); // Real capture exactly on the boundary.
  f.time(NOW + 60000);
  const carried = await f.data.priceHistory(detail({ window: '1h' }), access);
  assert.equal(carried.points[0].carried, true);
  assert.equal(carried.points[0].observed_at, iso(NOW - 3600000));
  assert.equal(carried.points[0].at, iso(NOW - 3600000 + 60000));
});
test('home spread signs, total sides and three-way soccer draw/home prices are preserved', async () => {
  const spread = fixture([selection(1, { player: '', prop: '1h_spread', handicap: '-3.5', side_labels: ['BOS', 'NYK'] })]);
  const home = await spread.data.priceHistory(detail({ side: 1, books: ['dk'] }), access);
  assert.equal(home.selection.line, 3.5); assert.equal(home.selection.side, 'NYK');
  assert.equal(home.points[0].prices.dk, -130);
  const total = fixture([selection(1, { player: '', prop: 'home_total', handicap: '110.5' })]);
  const under = await total.data.priceHistory(detail({ side: 1 }), access);
  assert.equal(under.selection.line, 110.5); assert.equal(under.selection.side, 'Under');
  const soccer = fixture([selection(1, { player: '', prop: 'ml', handicap: '', side_labels: ['Away', 'Draw', 'Home'],
    points: [[(NOW - 3600000) / 1000, { dk: [200, 250, 120], fd: [210, 240, 115] }]] })], 'soccer');
  const draw = await soccer.data.priceHistory(detail({ sport: 'soccer', side: 1 }), access);
  const team = await soccer.data.priceHistory(detail({ sport: 'soccer', side: 2 }), access);
  assert.equal(draw.points[0].prices.dk, 250); assert.equal(team.points[0].prices.dk, 120);
  assert.equal(team.selection.side, 'Home');
});
test('one-sided, started and stale prices stay available as history; old days never substitute for today', async () => {
  const f = fixture([selection(1, { start: iso(NOW - 60000), points: [[(NOW - 3600000) / 1000, { dk: [200, null] }]] })]);
  const result = await f.data.priceHistory(detail(), access);
  assert.equal(result.status, 'ok'); assert.equal(result.selection.capture_status, 'started');
  assert.equal(result.points[0].prices.dk, 200);
  const missing = await f.data.priceHistory(detail({ side: 1 }), access);
  assert.equal(missing.status, 'no_prices'); assert.deepEqual(missing.chart_points, []);
  const stale = fixture(); stale.time(NOW + 61 * 60000);
  assert.equal((await stale.data.priceHistory(detail(), access)).selection.capture_status, 'started');
  const notStarted = fixture([selection(1, { start: iso(NOW + 5 * 3600000) })]); notStarted.time(NOW + 61 * 60000);
  assert.equal((await notStarted.data.priceHistory(detail(), access)).selection.capture_status, 'stale');
  f.time(Date.parse('2026-12-09T05:00:00Z'));
  assert.equal((await f.data.priceHistory(detail(), access)).status, 'awaiting_today');
});
test('unknown books and ids report no data without silently substituting another book', async () => {
  const f = fixture();
  const missing = await f.data.priceHistory(detail({ books: ['pn'] }), access);
  assert.equal(missing.status, 'no_prices'); assert.deepEqual(missing.books, []);
  assert.deepEqual(missing.unavailable_books, ['pn']); assert.ok(missing.available_books.includes('dk'));
  assert.equal((await f.data.priceHistory(detail({ id: id(999) }), access)).status, 'not_found');
});
test('history access is Sharp-only and uses validated sport/id/side with cancellation', async () => {
  const f = fixture();
  for (const tier of ['free', 'analyst']) {
    await assert.rejects(f.data.priceHistory(detail(), { tier }));
    await assert.rejects(f.data.searchMarketHistory({ sport: 'nba' }, { tier }));
  }
  await assert.rejects(f.data.priceHistory(detail({ sport: '../private' }), access));
  await assert.rejects(f.data.priceHistory(detail({ id: '../private' }), access));
  assert.equal(f.reads(), 0);
  await assert.rejects(f.data.priceHistory(detail({ side: 2 }), access));
  await assert.rejects(f.data.priceHistory(detail(), { ...access, signal: AbortSignal.abort() }));
});
test('complete chart and paged data stay consistent without overflowing the tool payload', async () => {
  const start = Date.parse('2026-12-08T05:00:00Z');
  const points = Array.from({ length: 1000 }, (_, i) => [(start + i * 60000) / 1000,
    { dk: [100 + i % 40, -120], fd: [110, -130], pn: [-110, -110], circa: [-120, 100] }]);
  const f = fixture([selection(1, { points })]);
  const first = await f.data.priceHistory(detail({ limit: 60 }), access);
  const next = await f.data.priceHistory(detail({ offset: first.next_offset, limit: 60 }), access);
  assert.equal(first.returned_points, 60); assert.equal(first.next_offset, 60);
  assert.ok(first.total_points >= 1000); assert.equal(first.chart_points.length, first.total_points);
  assert.ok(next.points[0].at > first.points.at(-1).at);
  const { chart_points, ...publicData } = first;
  assert.ok(Buffer.byteLength(JSON.stringify(publicData)) < 30000);
  const image = await renderPriceHistoryChart(first, chart_points, 'american');
  const png = Buffer.from(image.data, 'base64');
  assert.ok(png.byteLength < 512 * 1024);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.readUInt32BE(16), 1120); assert.equal(png.readUInt32BE(20), 640);
});
test('chart breaks at nulls, escapes labels, and supports single points and cancellation', async () => {
  const f = fixture([selection(1, { player: '<image href="https://attacker.test/x"/>' })]);
  const result = await f.data.priceHistory(detail({ books: ['dk'] }), access);
  const svg = priceHistorySvg(result, result.chart_points, 'probability');
  assert.ok(svg.includes('&lt;image')); assert.ok(!svg.includes('<image '));
  assert.equal((svg.match(/<path /g) || []).length, 1); // No connection across the withdrawn quote.
  assert.ok(svg.includes('Raw implied probability (%)'));
  const single = await renderPriceHistoryChart(result, result.chart_points.slice(0, 1), 'american');
  assert.equal(single.mimeType, 'image/png');
  await assert.rejects(renderPriceHistoryChart(result, result.chart_points, 'american', AbortSignal.abort()));
});
test('real MCP history tools return chart images plus paged data, with no internal full-series field', async () => {
  const f = fixture();
  const { server } = createAssistantMcpServer({ tier: 'sharp', remote: true,
    queryMarketHistory: args => f.data.searchMarketHistory(args, access), queryPriceHistory: args => f.data.priceHistory(args, access) });
  const client = new Client({ name: 'history-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  try {
    const discovery = await client.callTool({ name: 'search_market_history', arguments: { sport: 'nba' } });
    assert.equal(discovery.structuredContent.rows[0].id, id(1));
    const args = { sport: 'nba', id: id(1), side: 0, limit: 1 };
    const chart = await client.callTool({ name: 'get_price_history', arguments: args });
    assert.equal(chart.isError, undefined); assert.equal(chart.content[1].mimeType, 'image/png');
    assert.equal(chart.structuredContent.points.length, 1);
    assert.equal(chart.structuredContent.chart.plotted_points, 4);
    assert.equal(chart.structuredContent.chart_points, undefined);
    assert.equal(JSON.parse(chart.content[0].text).chart_points, undefined);
    const dataOnly = await client.callTool({ name: 'get_price_history', arguments: { ...args, include_chart: false } });
    assert.equal(dataOnly.content.length, 1); assert.equal(dataOnly.structuredContent.chart.available, false);
    const wrongDate = await client.callTool({ name: 'get_price_history', arguments: { ...args, date: '2025-01-01' } });
    assert.equal(wrongDate.isError, true);
    assert.equal(new URL(chart.structuredContent.source.url).searchParams.get('games'), 'BOS @ NYK');
  } finally { await client.close(); await server.close(); }
});

test('website returns a Jarvis ATGS graph from one-sided started-game prices without sending PNGs to the model', async () => {
  const f = fixture([selection(1, { player: 'Seth Jarvis', game: 'CAR @ PIT', prop: 'atgs', handicap: '0.5',
    start: iso(NOW - 15 * 60000), points: [
      [(NOW - 3 * 3600000) / 1000, { dk: [300, null], fd: [320, null] }],
      [(NOW - 30 * 60000) / 1000, { dk: [240, null], fd: [250, null] }],
    ] })], 'nhl');
  assert.deepEqual((await f.data.biggestMoves({ sport: 'nhl', window: 'today' }, access)).rows, []);
  const routes = new Map(), bodies = []; let tier = 'free', reads = 0, reserved = 0;
  const app = { get: (path, ...handlers) => routes.set(path, handlers.at(-1)), post: (path, ...handlers) => routes.set(path, handlers.at(-1)) };
  registerAssistantRoutes(app, { movement, now: () => NOW, json: () => () => {},
    env: { ASSISTANT_ENABLED: 'true', ASSISTANT_ACCESS_MODE: 'sharp', OPENAI_API_KEY: 'test-only', ASSISTANT_USAGE_FILE: 'unused' },
    supabase: { auth: { getUser: async () => ({ data: { user: { id: 'member' } } }) } }, getTier: async () => tier,
    getEV: async args => { reads++; assert.equal(args.props, 'line_movement_nhl'); return gzipSync(JSON.stringify(f.payload)); },
    getSnapshotMetadata: () => ({ dataset: 'line_movement_nhl', version: iso(NOW) }),
    reserveBudget: async () => { reserved++; return { remaining_today: 19 }; },
    fetchImpl: async (_url, request) => {
      const body = JSON.parse(request.body); bodies.push(body);
      assert.equal(request.body.includes('iVBORw0KGgo'), false);
      assert.equal(request.body.includes('chart_points'), false);
      const call = (name, args) => Response.json({ output: [{ type: 'function_call', name, call_id: `history-${bodies.length}`, arguments: JSON.stringify(args) }] });
      if (bodies.length === 1) {
        assert.equal(body.tools.length, 11);
        return call('search_market_history', { sport: 'nhl', search: 'Seth Jarvis', market: 'atgs', scope: 'player_props', window: 'today' });
      }
      const output = JSON.parse(body.input.at(-1).output);
      if (bodies.length === 2) {
        assert.equal(output.rows[0].player, 'Seth Jarvis');
        assert.equal(output.rows[0].capture_status, 'started');
        assert.deepEqual(output.rows[0].side_labels, ['Over', 'Under']);
        assert.equal(output.rows[0].lines_by_side[0], 0.5);
        return call('get_price_history', { sport: 'nhl', id: output.rows[0].id, side: 0, window: 'today' });
      }
      assert.equal(output.chart.displayed_on_website, true);
      assert.equal(output.summaries.dk.first_price, 300);
      assert.equal(output.summaries.dk.last_price, 240);
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text',
        text: 'Jarvis over 0.5 ATGS shortened from +300 to +240 at DraftKings. The graph shows the recorded pregame prices.' }] }] });
    } });
  const request = { headers: { authorization: 'Bearer member' }, body: { messages: [{ role: 'user', content: 'How did Seth Jarvis ATGS price move throughout the day' }] } };
  const response = () => {
    const res = new EventEmitter(); res.statusCode = 200; res.headers = {};
    res.set = (name, value) => { res.headers[name] = value; return res; };
    res.status = code => { res.statusCode = code; return res; };
    res.json = body => { res.body = body; res.writableEnded = true; return res; };
    return res;
  };
  const denied = response(); await routes.get('/api/assistant/chat')(request, denied);
  assert.equal(denied.statusCode, 403); assert.equal(reads + reserved + bodies.length, 0);
  tier = 'sharp';
  const res = response(); await routes.get('/api/assistant/chat')(request, res);
  assert.equal(res.statusCode, 200); assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assert.equal(reserved, 1); assert.equal(bodies.length, 3); assert.equal(reads, 2);
  assert.equal(res.body.remaining_today, 19); assert.equal(res.body.charts.length, 1);
  assert.match(res.body.answer, /\+300 to \+240/);
  assert.match(res.body.charts[0].alt, /Seth Jarvis \/ atgs \/ Over 0.5/);
  const png = Buffer.from(res.body.charts[0].data, 'base64');
  assert.equal(png.readUInt32BE(16), 1120); assert.equal(png.readUInt32BE(20), 640);
  assert.ok(png.length <= 512 * 1024);
  assert.ok(res.body.sources.some(source => source.updated === iso(NOW)));
});

test('website chart attachments are request-local, deduplicated, and retain data on renderer failure', async () => {
  const f = fixture();
  const options = { tier: 'sharp', queryPriceHistory: args => f.data.priceHistory(args, access) };
  const tools = await createAssistantTools(options), other = await createAssistantTools(options);
  try {
    const args = detail({ limit: 1 });
    const textOnly = await tools.call('get_price_history', { ...args, include_chart: false });
    assert.equal(textOnly.chart.available, false); assert.equal(tools.charts().length, 0);
    const first = await tools.call('get_price_history', args);
    assert.equal(first.chart.displayed_on_website, true); assert.equal(tools.charts().length, 1);
    assert.equal(JSON.stringify(first).includes('iVBORw0KGgo'), false);
    await tools.call('get_price_history', { ...args, offset: 1 });
    assert.equal(tools.charts().length, 1); assert.equal(other.charts().length, 0);
    const empty = await other.call('get_price_history', { ...args, books: ['missing'] });
    assert.equal(empty.status, 'no_prices'); assert.equal(empty.chart.displayed_on_website, false);
    assert.equal(other.charts().length, 0);
    const invalid = await other.call('get_price_history', { ...args, side: 2 });
    assert.equal(invalid.isError, true); assert.equal(other.charts().length, 0);
    await tools.call('get_price_history', { ...args, books: ['dk'] });
    await tools.call('get_price_history', { ...args, books: ['fd'] });
    const capped = await tools.call('get_price_history', { ...args, scale: 'probability' });
    assert.equal(tools.charts().length, 3); assert.equal(capped.chart.displayed_on_website, false);
  } finally { await tools.close(); await other.close(); }
  assert.equal(tools.charts().length, 0);
  const failed = await createAssistantTools({ ...options, queryPriceHistory: async args => {
    const report = await f.data.priceHistory(args, access);
    return { ...report, chart_points: Array(1003).fill(report.chart_points[0]) };
  } });
  try {
    const report = await failed.call('get_price_history', detail());
    assert.equal(report.chart.available, false); assert.equal(report.chart.displayed_on_website, false);
    assert.match(report.chart.note, /renderer is temporarily unavailable/);
    assert.equal(report.summaries.dk.first_price, 110); assert.equal(failed.charts().length, 0);
  } finally { await failed.close(); }
});
