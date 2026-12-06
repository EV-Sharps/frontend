import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createSnapshotReader, createResultCache, selectOddsRows } from './assistant-cache.mjs';
import { createAssistantDataService } from './assistant-data.mjs';
import { searchRecommendations, rankDevigResults } from './assistant-reports.mjs';
import { createAssistantTools } from './assistant-tools.mjs';
import { datasetAccess, ODDS_SPORTS, oddsDataset, marketCode } from './assistant-datasets.mjs';

const page = createRequire(import.meta.url)('../devig-results.js');
const NOW = Date.parse('2026-12-06T00:54:00Z');
const iso = ms => new Date(ms).toISOString();
const options = { sport: 'nhl', prop: 'atgs', reference_book: 'circa', betting_book: 'best',
  side: 'over', method: 'mult', minimum_ev: 0, limit: 8 };
const row = { player: 'Test Player', team: 'away', game: 'away @ home', dt: '2026-12-05',
  prop: 'atgs', handicap: '0.50', under: false, bookOdds: { circa: '+200/-250', fd: '+250' } };
const feed = () => ({ data: [structuredClone(row)], times: { [row.game]: iso(NOW + 3600000) },
  updated: { circa: iso(NOW - 60000), fd: iso(NOW - 60000) } });

function store() {
  const values = new Map(), metadata = new WeakMap(), reads = [];
  const publish = (dataset, data, version = iso(NOW), meta = {}) => {
    const buffer = gzipSync(JSON.stringify(data));
    metadata.set(buffer, { dataset, version, ...meta }); values.set(dataset, buffer); return buffer;
  };
  return { publish, reads, getSnapshotMetadata: buffer => metadata.get(buffer),
    getEV: async ({ props, free }) => { const key = `${props}${free ? '_free' : ''}`; reads.push(key); return values.get(key); } };
}

test('sports and dedicated scorer feeds route to matching snapshots with access checks', async () => {
  const source = store();
  const cases = [
    ['nfl', 'passing yards', 'nfl', 'pass_yd'], ['nfl', 'anytime touchdown', 'attd', 'attd'],
    ['mlb', 'home runs', 'dingers', 'hr'], ['mlb', 'pitcher strikeouts', 'strikeouts', 'k'],
    ['wnba', 'points', 'wnba', 'pts'], ['ncaaf', 'rushing yards', 'ncaaf', 'rush_yd'],
    ['ncaab', 'rebounds', 'ncaab', 'reb'], ['soccer', 'shots', 'soccer', 'shots'],
    ['cup', 'shots on target', 'cup', 'sot'],
  ];
  for (const [, , dataset, market] of cases) {
    const snapshot = feed(); snapshot.data[0].prop = market;
    if (dataset === 'dingers') { delete snapshot.data[0].prop; delete snapshot.data[0].handicap; }
    source.publish(dataset, snapshot);
  }
  const data = createAssistantDataService({ ...source, now: () => NOW });
  for (const [sport, prop, dataset, market] of cases) {
    assert.equal(oddsDataset(sport, prop), dataset);
    const result = await data.positiveEV({ ...options, sport, prop }, { tier: 'sharp' });
    assert.equal(result.snapshot.dataset, dataset);
    assert.equal(result.rows[0].market, market);
    assert.equal(result.rows[0].line, .5);
    assert.equal(result.rows[0].ev_percent, 11.36);
  }
  assert.equal(marketCode('shots', 'nhl'), 'sog');
  assert.equal(marketCode('shots on goal', 'soccer'), 'sot');
  assert.equal(marketCode('shots', 'cup'), 'shots');
  assert.throws(() => oddsDataset('tennis', 'pts'), /Unsupported/);
  assert.throws(() => datasetAccess('soccer', 'free'), /not available/);
  assert.equal(datasetAccess('nfl', 'free').expected, 'nfl_free');
  source.publish('nfl', feed(), iso(NOW + 1000), { dataset: 'nba' });
  await assert.rejects(() => data.readOdds({ sport: 'nfl', tier: 'sharp' }), /snapshot/);
});

test('tools expose each supported sport, separate touchdowns, correct page links and empty seasonal feeds', async () => {
  const source = store();
  for (const sport of ODDS_SPORTS) source.publish(sport, { data: [], times: {}, updated: {} });
  const nfl = feed(); nfl.data[0].prop = 'pass_yd';
  nfl.data[0].hitRates = { L10: { w: 8, t: 10, p: 80 } };
  const td = feed(); td.data[0].prop = 'attd'; td.data[0].hitRates = { L10: { w: 7, t: 10, p: 70 } };
  source.publish('nfl', nfl); source.publish('attd', td);
  source.publish('dingers', { data: [], times: {}, updated: {} });
  source.publish('strikeouts', { data: [], times: {}, updated: {} });
  source.publish('atgs', { data: [], times: {}, updated: {} });
  const soccer = feed(); soccer.data[0].prop = 'shots';
  soccer.data.push({ ...soccer.data[0], player: '', prop: 'spread' }); source.publish('soccer', soccer);
  const published = recommendations(); published.picks[0].sport = 'soccer'; published.picks[0].prop = 'shots';
  source.publish('recommendations', published);
  const data = createAssistantDataService({ ...source, now: () => NOW });
  const tools = await createAssistantTools({ tier: 'sharp', site: 'http://localhost:3000', now: () => NOW,
    readOdds: args => data.readOdds(args), queryPositiveEV: args => data.positiveEV(args, { tier: 'sharp' }),
    queryRecommendations: args => data.recommendations(args, { tier: 'sharp' }) });
  try {
    for (const sport of ODDS_SPORTS) {
      const markets = await tools.call('get_available_markets', { sport });
      assert.equal(markets.sport, sport);
      assert.equal(markets.isError, undefined);
    }
    assert.deepEqual((await tools.call('get_available_markets', { sport: 'nfl' })).markets, ['attd', 'pass_yd']);
    assert.deepEqual((await tools.call('get_available_markets', { sport: 'soccer' })).markets, ['shots']);
    assert.equal((await tools.call('search_props', { sport: 'nfl', prop: 'passing yards', minimum_hit_rate: 70 })).rows[0].hit_rate_sample, 10);
    const touchdown = await tools.call('search_positive_ev', { sport: 'nfl', prop: 'anytime touchdown', reference_book: 'circa', method: 'mult' });
    assert.equal(touchdown.filters.side, 'over');
    assert.equal(touchdown.rows[0].ev_percent, 11.36);
    assert.equal(touchdown.source.url, 'http://localhost:3000/tds.html?prop=attd&devig=circa&method=mult&ou=o');
    const details = await tools.call('get_prop_details', { sport: 'nfl', prop: 'attd', player: row.player });
    assert.equal(details.source.url, 'http://localhost:3000/tds.html');
    assert.equal(details.rows[0].hit_rates.L10.percent, 70);
    for (const [prop, path] of [['home runs', 'dingers'], ['strikeouts', 'strikeouts']]) {
      const report = await tools.call('search_positive_ev', { sport: 'mlb', prop, reference_book: 'circa' });
      assert.equal(report.total_matches, 0);
      assert.equal(report.isError, undefined);
      assert.equal(new URL(report.source.url).pathname, `/${path}.html`);
    }
    const shots = await tools.call('search_positive_ev', { sport: 'soccer', prop: 'shots', reference_book: 'circa', method: 'mult' });
    assert.equal(shots.rows[0].market, 'shots');
    const recommended = await tools.call('search_recommendations', { sport: 'soccer', prop: 'shots' });
    assert.equal(recommended.rows.length, 1);
    assert.equal((await tools.call('search_props', { sport: 'soccer' })).rows.length, 1);
    const spread = await tools.call('search_positive_ev', { sport: 'soccer', prop: 'spread', reference_book: 'circa' });
    assert.equal(spread.total_matches, 0);
    assert.equal(spread.skipped.unsupported_team_market, 1);
    assert.equal((await tools.call('search_props', { sport: 'tennis' })).isError, true);
  } finally { await tools.close(); }
});

test('100 simultaneous users share one decode and EV calculation; versions and tiers stay separate', async () => {
  const source = store(); source.publish('atgs', feed()); source.publish('atgs_free', { ...feed(), data: [] });
  const data = createAssistantDataService({ ...source, now: () => NOW });
  const reports = await Promise.all(Array.from({ length: 100 }, () => data.positiveEV(options, { tier: 'sharp' })));
  assert.ok(reports.every(report => report.rows.length === 1));
  assert.equal(source.reads.length, 1);
  assert.equal(data.stats().snapshots.decodes, 1);
  assert.equal(data.stats().ev_calculations, 1);
  reports[0].rows[0].odds = 9999;
  assert.equal((await data.positiveEV(options, { tier: 'sharp' })).rows[0].odds, 250);
  assert.equal((await data.positiveEV(options, { tier: 'free' })).rows.length, 0);
  const newer = feed(); newer.data[0].bookOdds.fd = '+300'; source.publish('atgs', newer, iso(NOW + 1000));
  assert.equal((await data.positiveEV(options, { tier: 'sharp' })).rows[0].odds, 300);
  assert.equal(data.stats().snapshots.decodes, 3);
  assert.throws(() => datasetAccess('recommendations', 'free'));
  assert.throws(() => datasetAccess('unknown', 'sharp'));
});

test('large odds feeds discard chart history and retain the compact odds across questions', async () => {
  const source = store(), payload = feed();
  payload.data[0].oddsChart = { history: 'x'.repeat(33 * 1024 * 1024) };
  payload.data[0].logs = [{ private_history: 'not used by the assistant' }];
  payload.data[0].hitRates = { L10: { w: 8, t: 10, p: 80 } };
  source.publish('atgs', payload);
  const reader = createSnapshotReader({ ...source, maxBytes: 20000 });
  const args = { expected: 'atgs', request: { props: 'atgs' }, kind: 'odds' };
  const compact = await reader.read(args);
  assert.equal(compact.data[0].oddsChart, undefined);
  assert.equal(compact.data[0].logs, undefined);
  assert.deepEqual(compact.data[0].bookOdds, row.bookOdds);
  assert.equal(compact.data[0].hitRates.L10.p, 80);
  assert.equal(selectOddsRows(compact, { prop: 'atgs' }).length, 1);
  assert.ok(JSON.stringify(compact).length < 2000);
  assert.equal(await reader.read(args), compact);
  assert.equal(reader.stats().decodes, 1);
  assert.equal(reader.stats().entries, 1);
  assert.ok(reader.stats().estimated_bytes < 20000);
});

test('cached EV rechecks quote expiry at the inclusive ten-minute boundary and game start', async () => {
  let clock = NOW + 9 * 60000;
  const source = store(); source.publish('atgs', feed());
  const data = createAssistantDataService({ ...source, now: () => clock });
  assert.equal((await data.positiveEV(options, { tier: 'sharp' })).rows.length, 1);
  clock++;
  assert.equal((await data.positiveEV(options, { tier: 'sharp' })).rows.length, 0);
  clock = NOW;
  const upcoming = feed(); upcoming.times[row.game] = iso(NOW + 15000);
  source.publish('atgs', upcoming, iso(NOW + 1000));
  assert.equal((await data.positiveEV(options, { tier: 'sharp' })).rows.length, 1);
  clock += 15000;
  assert.equal((await data.positiveEV(options, { tier: 'sharp' })).rows.length, 0);
});

test('cache updates displayed ages and accepts newly valid future timestamps without a new build', async () => {
  let clock = NOW;
  const source = store(), future = feed();
  future.updated.circa = iso(NOW + 90000); source.publish('atgs', future);
  const data = createAssistantDataService({ ...source, now: () => clock });
  assert.equal((await data.positiveEV(options, { tier: 'sharp' })).rows.length, 0);
  clock += 30000;
  assert.equal((await data.positiveEV(options, { tier: 'sharp' })).rows.length, 1);
  clock += 10000;
  const report = await data.positiveEV(options, { tier: 'sharp' });
  assert.equal(report.rows[0].age_minutes, 1.7);
  assert.equal(data.stats().ev_calculations, 2);
});

test('book aliases and feed codes share the same cached EV result without changing freshness or prices', async () => {
  const source = store(), payload = feed();
  payload.data[0].bookOdds.dk = '+240'; payload.updated.dk = iso(NOW - 60000);
  source.publish('atgs', payload);
  const data = createAssistantDataService({ ...source, now: () => NOW });
  const named = await data.positiveEV({ ...options, betting_book:'draftkings' }, {tier:'sharp'});
  const coded = await data.positiveEV({ ...options, betting_book:'dk' }, {tier:'sharp'});
  assert.deepEqual(named, coded);
  assert.equal(coded.rows[0].betting_book, 'dk');
  assert.equal(coded.rows[0].odds, 240);
  assert.equal(data.stats().ev_calculations, 1);
  await assert.rejects(() => data.positiveEV({ ...options, betting_book:'typo' }, {tier:'sharp'}), /Unsupported betting book/);
});

test('prediction reference names share cached results with codes and keep separate reference timestamps', async () => {
  const source = store(), snapshot = feed();
  const references = { nv: 'novig', kal: 'kalshi', poly: 'polymarket', px: 'prophetx' };
  for (const code of Object.keys(references)) {
    snapshot.data[0].bookOdds[code] = '200/-250';
    snapshot.updated[code] = iso(NOW - 60000);
  }
  source.publish('atgs', snapshot);
  const data = createAssistantDataService({ ...source, now: () => NOW });
  for (const [code, alias] of Object.entries(references)) {
    const named = await data.positiveEV({ ...options, reference_book: alias }, { tier: 'sharp' });
    const canonical = await data.positiveEV({ ...options, reference_book: code }, { tier: 'sharp' });
    assert.deepEqual(named, canonical);
    assert.equal(named.filters.reference_book, code);
    assert.equal(named.rows[0].reference_book, code);
    assert.equal(named.source_updates[code], snapshot.updated[code]);
  }
  assert.equal(data.stats().ev_calculations, 4);
  assert.equal(data.stats().snapshots.decodes, 1);
});

test('snapshot indexes normalize numeric lines and decoded LRU stays within its budget', async () => {
  const source = store(); source.publish('atgs', feed()); source.publish('nhl', feed());
  const reader = createSnapshotReader({ ...source, maxEntries: 1, maxBytes: 20000 });
  const read = expected => reader.read({ expected, request: { props: expected }, kind: 'odds' });
  const first = await read('atgs');
  assert.equal(selectOddsRows(first, { prop: 'atgs', player: 'TEST', line: .5 }).length, 1);
  await read('nhl'); await read('atgs');
  assert.equal(reader.stats().decodes, 3);
  assert.equal(reader.stats().entries, 1);
  assert.ok(reader.stats().estimated_bytes <= 20000);
  const tiny = createSnapshotReader({ ...source, maxBytes: 1 });
  await tiny.read({ expected: 'atgs', request: { props: 'atgs' }, kind: 'odds' });
  assert.equal(tiny.stats().entries, 0);
});

test('wrong, invalid and backwards snapshot versions fail closed', async () => {
  const source = store(), reader = createSnapshotReader(source);
  const read = () => reader.read({ expected: 'atgs', request: { props: 'atgs' }, kind: 'odds' });
  source.publish('atgs', feed()); await read();
  source.publish('atgs', feed(), iso(NOW - 1000)); await assert.rejects(read, /backwards/);
  source.publish('atgs', feed(), 'invalid'); await assert.rejects(read, /snapshot/);
  source.publish('atgs', feed(), iso(NOW), { dataset: 'atgs_free' }); await assert.rejects(read, /snapshot/);
  source.publish('atgs', { data: null }, iso(NOW + 1000)); await assert.rejects(read, /odds snapshot/);
});

test('one disconnected caller cannot cancel a shared snapshot load', async () => {
  const source = store(); source.publish('atgs', feed());
  let release; const gate = new Promise(resolve => { release = resolve; });
  const reader = createSnapshotReader({ ...source, getEV: async request => { await gate; return source.getEV(request); } });
  const controller = new AbortController(), args = { expected: 'atgs', request: { props: 'atgs' }, kind: 'odds' };
  const cancelled = reader.read({ ...args, signal: controller.signal }), survivor = reader.read(args);
  controller.abort(); release();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal((await survivor).data.length, 1); assert.equal(reader.stats().decodes, 1);
});

test('small result cache expires values, bounds retention and returns independent copies', () => {
  let clock = 1;
  const cache = createResultCache({ maxEntries: 1, maxBytes: 100, now: () => clock });
  cache.set('a', { rows: [1] }, 5); cache.get('a').rows.push(2);
  assert.deepEqual(cache.get('a').rows, [1]);
  cache.set('b', { rows: [2] }, 5); assert.equal(cache.get('a'), null);
  clock = 5; assert.equal(cache.get('b'), null); assert.equal(cache.stats().bytes, 0);
  cache.set('large', { text: 'x'.repeat(101) }, 10); assert.equal(cache.stats().entries, 0);
});

function recommendations() {
  return { generated_at: iso(NOW), date: '2026-12-05', criteria: { timezone: 'America/New_York',
    max_age_minutes: 10, min_minutes_to_start: 5, min_references: 3, min_ev: 3, min_floor_ev: 1 },
  picks: [{ sport: 'nhl', player: 'Test Player', game: row.game, prop: 'atgs', handicap: .5, book: 'fd',
    odds: 250, ev: 8, floor_ev: 4, quote_updated: iso(NOW - 60000), start: iso(NOW + 3600000),
    reference_age_minutes: { circa: 1, pn: 1, dk: 1 }, reference_books: ['circa', 'pn', 'dk'] }] };
}

test('published recommendations preserve build EV and recheck quotes, references, dates and start buffer', () => {
  const args = { minimum_ev: 0, limit: 5 }, base = recommendations();
  const result = searchRecommendations(base, args, NOW);
  assert.equal(result.rows[0].ev_percent, 8); assert.equal(result.rows[0].floor_ev_percent, 4);
  assert.equal(searchRecommendations(base, { ...args, sport: 'nba' }, NOW).rows.length, 0);
  for (const change of [
    r => { r.picks[0].reference_age_minutes.pn = 11; },
    r => { r.picks[0].quote_updated = iso(NOW - 11 * 60000); },
    r => { r.picks[0].start = iso(NOW + 5 * 60000); },
    r => { r.date = '2026-12-04'; },
    r => { r.generated_at = iso(NOW + 60000); },
  ]) {
    const report = structuredClone(base); change(report);
    assert.equal(searchRecommendations(report, args, NOW).expired_matches, 1);
  }
  assert.equal(searchRecommendations(base, args, NOW + 9 * 60000 + 1).rows.length, 0);
});

const historyArgs = { sport: 'nhl', book: 'best', method: 'probit', price_source: 'archive',
  staking: 'flat', metric: 'profit', minimum_bets: 1, limit: 10 };
const cell = overrides => ({ date: '2026-12-04', book: 'best', prop: 'sog', reference: 'pn+circa;1+1',
  method: 'probit', odds_band: '+100..+200', selected: 7, wins: 3, losses: 1, pushes: 1,
  pending: 1, ungraded: 1, profit_units: 2.5, ev_sum: 20, kelly_stake_units: 8,
  kelly_profit_units: 3.5, ...overrides });
const history = () => ({ version: 1, sport: 'nhl', price_source: 'archive', kelly_version: 1,
  generated_at: iso(NOW - 3600000), window: { start: '2026-12-01', end: '2026-12-04' },
  references: ['pn+circa;1+1', 'circa+pn;2+2', 'fd;1'].map(id => ({ id, name: id })),
  methods: [{ id: 'probit', name: 'Probit' }, { id: 'mult', name: 'Multiplicative' }],
  config: { stake_units: 1, kelly_fraction: .25, kelly_bankroll_units: 100 }, cells: [],
  best_cells: [cell({}), cell({ reference: 'circa+pn;2+2', profit_units: 99 }),
    cell({ date: '2026-12-03', reference: 'circa+pn;2+2' }),
    cell({ reference: 'fd;1', prop: 'atgs', profit_units: 5 }), cell({ method: 'mult' })] });
const dimensions = ['date', 'book', 'prop', 'reference', 'method', 'odds_band', 'share_odds_bucket'];
const metrics = ['selected', 'wins', 'losses', 'pushes', 'pending', 'ungraded', 'profit_units', 'ev_sum', 'kelly_stake_units', 'kelly_profit_units'];
function compact(report) {
  const dictionaries = Object.fromEntries(dimensions.map(key => [key, []]));
  const encode = rows => rows.map(cell => [...dimensions.map(key => {
    if (cell[key] == null) return null;
    if (!dictionaries[key].includes(cell[key])) dictionaries[key].push(cell[key]);
    return dictionaries[key].indexOf(cell[key]);
  }), ...metrics.map(key => cell[key])]);
  return { ...report, version: 2, cell_encoding: 'indexed-v1',
    cell_fields: [...dimensions, ...metrics, 'best_hit', 'highest_odds_hit', 'lowest_odds_hit'],
    cell_dictionaries: dictionaries, hit_table: [], cells: encode(report.cells), best_cells: encode(report.best_cells) };
}

test('object and indexed devig rankings match the results page, including aliases, pushes and Kelly stakes', async () => {
  for (const report of [history(), compact(history())]) for (const staking of ['flat', 'quarter-kelly']) {
    const result = await rankDevigResults(report, { ...historyArgs, staking });
    assert.equal(result.rows.length, 2);
    for (const row of result.rows) {
      const expected = page.buildView(report, { book: 'best', reference: row.reference, method: 'probit', prop: row.prop, staking }).total;
      assert.equal(row.settled_bets, expected.settled);
      assert.equal(row.profit_units, expected.profit_units);
      assert.equal(row.roi_percent, Math.round(expected.roi * 100) / 100);
      assert.equal(row.stake_units, expected.stake_units);
    }
    assert.equal(result.rows.find(row => row.prop === 'sog').settled_bets, 10);
    assert.ok(result.rows.every(row => row.profit_units < 99));
  }
});

test('historical date/method/source filters never substitute opening, archived or missing Kelly data', async () => {
  const report = history();
  report.opening_report = { ...history(), price_source: 'opening', best_cells: [cell({ profit_units: 17 })] };
  assert.equal((await rankDevigResults(report, { ...historyArgs, price_source: 'opening' })).rows[0].profit_units, 17);
  assert.equal((await rankDevigResults(report, { ...historyArgs, prop: 'sog', start: '2026-12-04' })).rows[0].profit_units, 2.5);
  assert.equal((await rankDevigResults(report, { ...historyArgs, start: '2027-01-01' })).available, false);
  await assert.rejects(() => rankDevigResults(report, { ...historyArgs, start: '2026-02-30' }), /date range/);
  delete report.opening_report;
  assert.equal((await rankDevigResults(report, { ...historyArgs, price_source: 'opening' })).available, false);
  delete report.kelly_version;
  assert.equal((await rankDevigResults(report, { ...historyArgs, staking: 'quarter-kelly' })).available, false);
});

function chunks(source) {
  const base = history(), shell = { ...base, cells: [], best_cells: [] }, parts = [], payloads = new Map();
  const add = report => {
    const packed = compact(report), raw = JSON.stringify(packed), digest = createHash('sha256').update(raw).digest('hex');
    const descriptor = { dataset: `devig_results_nhl_part_${digest}`, digest, source: report.price_source,
      cells: packed.cells.length, best_cells: packed.best_cells.length, raw_bytes: Buffer.byteLength(raw), gzip_bytes: gzipSync(raw).length };
    parts.push(descriptor); payloads.set(descriptor.dataset, packed); source?.publish(descriptor.dataset, packed);
  };
  // The lower priority alias arrives first and must be replaced across part boundaries.
  add({ ...shell, best_cells: [base.best_cells[1], base.best_cells[2]] });
  add({ ...shell, best_cells: [base.best_cells[0], base.best_cells[3], base.best_cells[4]] });
  add({ ...shell, cells: [cell({ book: 'fd' })] });
  add({ ...shell, price_source: 'opening', best_cells: [cell({ profit_units: 55 })] });
  shell.opening_report = { ...shell, price_source: 'opening' };
  return { manifest: { version: 3, sport: 'nhl', report_encoding: 'chunked-indexed-v1', report: shell, parts }, payloads };
}

test('chunked rankings stream only relevant parts and deduplicate aliases across parts', async () => {
  const { manifest, payloads } = chunks(), reads = [];
  const readPart = async descriptor => { reads.push(descriptor.dataset); return payloads.get(descriptor.dataset); };
  const result = await rankDevigResults(manifest, historyArgs, { readPart });
  assert.deepEqual(result.rows, (await rankDevigResults(history(), historyArgs)).rows);
  assert.equal(reads.length, 2);
  assert.equal((await rankDevigResults(manifest, { ...historyArgs, price_source: 'opening' }, { readPart })).rows[0].profit_units, 55);
  assert.equal(reads.length, 3);
  const corrupt = structuredClone(manifest); corrupt.parts[0].dataset = 'nba';
  await assert.rejects(() => rankDevigResults(corrupt, historyArgs, { readPart }), /Invalid/);
  await assert.rejects(() => rankDevigResults(manifest, historyArgs, {
    readPart: async descriptor => ({ ...payloads.get(descriptor.dataset), generated_at: 'other build' }) }), /Invalid/);
});

test('concurrent historical queries share streaming work and reject damaged part content', async () => {
  const source = store(), { manifest } = chunks(source); source.publish('devig_results_nhl', manifest);
  const data = createAssistantDataService({ ...source, now: () => NOW });
  const reports = await Promise.all(Array.from({ length: 25 }, () => data.devigResults(historyArgs, { tier: 'sharp' })));
  assert.ok(reports.every(result => result.rows.length === 2));
  assert.equal(data.stats().history_calculations, 1);
  assert.equal(data.stats().snapshots.decodes, 3);
  await data.devigResults(historyArgs, { tier: 'sharp' });
  assert.equal(data.stats().history_calculations, 1);
  source.publish(manifest.parts[0].dataset, { damaged: true });
  const fresh = createAssistantDataService({ ...source, now: () => NOW });
  await assert.rejects(() => fresh.devigResults(historyArgs, { tier: 'sharp' }), /digest mismatch/);
});

test('MCP exposes compact search, separate details and both published build tools', async () => {
  const source = store(); source.publish('atgs', feed()); source.publish('recommendations', recommendations());
  source.publish('devig_results_nhl', history());
  const data = createAssistantDataService({ ...source, now: () => NOW }), access = { tier: 'sharp' };
  const tools = await createAssistantTools({ tier: 'sharp', now: () => NOW,
    readOdds: args => data.readOdds(args), readPresets: async () => ({ available: false }),
    queryPositiveEV: args => data.positiveEV(args, access), queryRecommendations: args => data.recommendations(args, access),
    queryDevigResults: args => data.devigResults(args, access) });
  try {
    assert.equal(tools.definitions.length, 8);
    const search = await tools.call('search_props', { sport: 'nhl', prop: 'atgs' });
    assert.equal(search.rows[0].prices_over_under, undefined);
    const details = await tools.call('get_prop_details', { sport: 'nhl', prop: 'atgs', player: 'Test', line: .5 });
    assert.equal(details.rows[0].prices_over_under.fd, '+250');
    const picks = await tools.call('search_recommendations', { sport: 'nhl' });
    assert.equal(picks.rows[0].ev_percent, 8);
    const ranks = await tools.call('rank_devig_results', { sport: 'nhl', minimum_bets: 1 });
    assert.equal(ranks.rows.length, 2);
    assert.ok(Buffer.byteLength(JSON.stringify(ranks)) < 5000);
    assert.ok(tools.sources().some(source => source.url.includes('devig-results?sport=nhl')));
  } finally { await tools.close(); }
});
