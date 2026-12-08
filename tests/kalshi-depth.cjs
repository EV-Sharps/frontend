'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const depth = require('../novig-depth.js');
const prediction = require('../prediction-depth.js');

const NOW = Date.parse('2026-10-28T18:00:00Z');
const stamp = delta => new Date(NOW + delta).toISOString();
const options = {book: 'kal'};
const order = (probability, contracts) => ({probability, contracts, stake_usd: '9999999', payout_usd: '9999999', odds: 'untrusted'});
function fixture() {
  const row = {player: 'test scorer', game: 'tor @ bos', prop: 'atgs', handicap: '0.5', dt: '2026-10-28', bookOdds: {fd: '400/-500', kal: '900/-1100'}, liquidity: {kal: [9000, 8000]}, links: {fd: 'https://sportsbook.example/goal'}};
  const entry = {schema_version: 1, market_id: 'KXNHLGOAL-26OCT28TORBOS-SCORER', ticker: 'KXNHLGOAL-26OCT28TORBOS-SCORER', event_id: 'KXNHLGOAL-26OCT28TORBOS', updated: stamp(-60000), expires_at: stamp(240000), starts_at: '2026-10-28T23:00:00Z', sides: [
    {side: 'over', outcome_id: 'market:yes', orders: [order('0.075', '14.07')], truncated: false},
    {side: 'under', outcome_id: 'market:no', orders: [order('0.92', '96.30'), order('0.915', '980.74'), order('0.91', '1000')], truncated: true}
  ]};
  const payload = {data: [row, {...row, under: true}], updated: {fd: stamp(-60000), kal: stamp(-60000)}, times: {[row.game]: entry.starts_at}, kalshiDepth: {[row.game]: {[row.player]: entry}}};
  return {row, entry, payload};
}
const inspect = f => depth.inspect(f.row, f.payload, {...options, now: NOW});
const merged = f => prediction.collect(f.row, f.payload.data, f.payload, {now: NOW, novigDepth: depth});

test('Kalshi dollar contracts retain fractional quantities and derive amounts from raw bids', () => {
  const [got] = depth.normalizeOrders([order('0.25', '200.50')], options);
  assert.equal(got.contracts, '200.50');
  assert.equal(got.payout_usd, 200.5);
  assert.equal(got.stake_usd, 50.125);
  assert.equal(got.opposite_stake_usd, 150.375);
  assert.equal(got.odds, 300);
  assert.equal(got.opposite_odds, -300);
  assert.equal(depth.wholeStake([got]), '$50');
  assert.equal(depth.wholeStake([got], true), '$150');
  assert.equal(depth.normalizeOrders([order('0.25', 20000)])[0].stake_usd, 50, 'Novig default retains cent contracts');
});

test('fractional Kalshi sums and comparison thresholds use exact decimal amounts', () => {
  const orders = depth.normalizeOrders([order('0.29', '100.00000000000000000001')], options);
  assert.equal(orders[0].contracts, '100.00000000000000000001');
  assert.equal(depth.wholeStake(orders), '$29');
  assert.equal(depth.compareOrders(orders, {odds: 400}, '29.000000000000000000001').substantial, true);
  assert.equal(depth.compareOrders(orders, {odds: 400}, '29.00000000000000000001').substantial, false);
  assert.equal(depth.wholeStake(depth.normalizeOrders([order('0.58', '1.25'), order('0.22', '1.25')], options)), '$1');
});

test('Kalshi accepts up to 100 levels and rejects invalid fractional quantities', () => {
  assert.equal(depth.normalizeOrders(Array(100).fill(order('0.5', '0.01')), options).length, 100);
  assert.deepEqual(depth.normalizeOrders(Array(101).fill(order('0.5', '0.01')), options), []);
  for (const contracts of [true, null, '', 0, '-0.1', '1e3', 'NaN', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(depth.normalizeOrders([order('0.5', contracts)], options), [], String(contracts));
  }
});

test('available Kalshi books complement the opposite bids with exact $1 payouts', () => {
  const f = fixture(), result = inspect(f);
  assert.equal(result.available, true);
  assert.equal(result.provider.name, 'Kalshi');
  assert.deepEqual(result.availableBooks[0].orders.map(level => level.probability), ['0.08', '0.085', '0.09']);
  assert.deepEqual(result.availableBooks[0].orders.map(level => level.odds), [1150, 1076, 1011]);
  assert.deepEqual(result.availableBooks[0].orders.map(level => depth.wholeStake([level])), ['$7', '$83', '$90']);
  assert.equal(result.availableBooks[1].orders[0].probability, '0.925');
  assert.equal(depth.wholeStake(result.availableBooks[1].orders), '$13');
  const markup = depth.renderResult(result);
  assert.match(markup, /Top 100 price levels shown/);
  assert.match(markup, /Yes \+1047/);
  assert.doesNotMatch(markup, /Novig|Top 20/);
  assert.match(depth.renderResult({...result, truncated: true}, 'resting'), /top 100 price levels/);
});

function extremeFixture() {
  const f = fixture();
  f.entry.sides[0].orders = [order('0.5', '2000'), order('0.01', '300000')];
  f.entry.sides[1].orders = [order('0.99', '1000000'), order('0.8', '10000')];
  return f;
}

function chartRows(markup, side) {
  const panel = markup.split(`data-book-side="${side}"`)[1].split('</section>')[0];
  return [...panel.matchAll(/<li class="nv-depth-chart-row".*?<\/li>/gs)].map(match => ({
    odds: Number(match[0].match(/class="nv-depth-chart-odds">([+-]\d+)/)[1]),
    width: Number(match[0].match(/--depth-width:([\d.]+)%/)[1]),
    capped: match[0].includes('nv-depth-capped'),
    html: match[0]
  }));
}

test('1% and 99% walls keep their dollars without flattening the shared available scale', () => {
  const result = inspect(extremeFixture()), before = structuredClone(result);
  const markup = depth.renderResult(result);
  assert.match(markup, /Bars scaled to <strong>\$2,000<\/strong>/);
  const yes = chartRows(markup, 'over'), no = chartRows(markup, 'under');
  assert.deepEqual(yes.map(({odds, width, capped}) => ({odds, width, capped})), [
    {odds: 9900, width: 100, capped: true}, {odds: 400, width: 100, capped: false}
  ]);
  assert.deepEqual(no.map(({odds, width, capped}) => ({odds, width, capped})), [
    {odds: 100, width: 50, capped: false}, {odds: -9900, width: 100, capped: true}
  ]);
  assert.match(yes[0].html, /\$10,000 available, bar capped/);
  assert.match(no[1].html, /title="\$297,000 \(bar capped\)"/);
  assert.match(markup, /<strong>\$12,000<\/strong>/);
  assert.match(markup, /<strong>\$298,000<\/strong>/);
  assert.deepEqual(result, before, 'display scaling must not change quotes, amounts, totals or comparisons');
});

test('more extreme prices are capped too, while 2% and 98% prices still set the scale', () => {
  for (const p of ['0.001', '0.999']) {
    const f = fixture();
    f.entry.sides[0].orders = [order('0.5', '2000'), order(p, '100000000')];
    f.entry.sides[1].orders = [order('0.02', '2000'), order('0.98', '100000')];
    const html = depth.renderResult(inspect(f));
    assert.match(html, /Bars scaled to <strong>\$2,000<\/strong>/);
    assert.equal(chartRows(html, 'under').filter(row => row.capped).length, 1);
    assert.deepEqual(chartRows(html, 'over').map(row => row.width), [100, 98]);
  }
});

test('all-extreme books fall back to the full dollar scale without hiding orders', () => {
  const f = fixture();
  f.entry.sides[0].orders = [order('0.01', '100000')];
  f.entry.sides[1].orders = [order('0.99', '100000')];
  const html = depth.renderResult(inspect(f));
  assert.doesNotMatch(html, /nv-depth-capped|nv-depth-scale-note|NaN|Infinity/);
  assert.equal(chartRows(html, 'under')[0].width, 100);
  assert.ok(Math.abs(chartRows(html, 'over')[0].width - 100 / 99) < .001);
});

test('small extreme-price orders retain proportional bars without an unnecessary scale notice', () => {
  const f = fixture();
  f.entry.sides[0].orders = [order('0.5', '4000'), order('0.01', '1000')];
  f.entry.sides[1].orders = [];
  const html = depth.renderResult(inspect(f));
  assert.doesNotMatch(html, /nv-depth-capped|nv-depth-scale-note/);
  assert.deepEqual(chartRows(html, 'under').map(row => row.width), [100, 49.5]);
});

test('previews and resting interest cap extreme bars using their displayed taker stakes', () => {
  const f = extremeFixture(), result = inspect(f);
  const preview = depth.renderPreview(result, f.row);
  assert.match(preview, /Bars scaled to <strong>\$2,000<\/strong>/);
  assert.equal((preview.match(/nv-depth-capped/g) || []).length, 2);
  assert.match(preview, /--preview-fill:50\.000%/);
  assert.match(preview, /\$297k/);
  const resting = depth.renderResult(result, 'resting');
  assert.match(resting, /Bars scaled to <strong>\$1,000<\/strong>/);
  assert.match(resting, /class="nv-depth-bar nv-depth-capped"[^>]*--depth-width:100\.00%/);
  assert.match(resting, /\$297,000/);
});

test('Kalshi freshness independently expires at fifteen minutes and never uses the Novig entry', () => {
  for (const changes of [{updated: stamp(-900001), expires_at: stamp(1)}, {expires_at: stamp(0)}, {updated: stamp(1)}, {starts_at: stamp(0)}, {schema_version: 2}]) {
    const f = fixture();
    Object.assign(f.entry, changes);
    assert.equal(inspect(f).available, false, JSON.stringify(changes));
  }
  const f = fixture();
  f.payload.novigDepth = f.payload.kalshiDepth;
  delete f.payload.kalshiDepth;
  assert.match(inspect(f).reason, /Kalshi/);
  assert.equal(inspect(f).available, false);
  assert.equal(depth.inspect(f.row, f.payload, {now: NOW}).available, false, 'fractional dollar quantities are invalid Novig contracts');
});

test('current Kalshi depth works without the top quote and accepts the .5 line spelling', () => {
  const f = fixture();
  delete f.row.bookOdds.kal;
  f.row.handicap = '.5';
  f.payload.updated.kal = stamp(-3600000);
  assert.equal(inspect(f).available, true);
  assert.equal(merged(f).sides.over.levels.filter(level => level.book === 'kal').length, 3);
  assert.equal(depth.inspect({...f.row, blurred: true}, f.payload, {...options, now: NOW}).available, false);
  assert.equal(depth.inspect({...f.row, dt: '2026-10-29'}, f.payload, {...options, now: NOW}).available, false);
});

test('merged Kalshi full depth replaces duplicate top quotes and reports its level limit', () => {
  const f = fixture(), before = JSON.stringify(f), result = merged(f);
  const levels = result.sides.over.levels.filter(level => level.book === 'kal');
  assert.deepEqual(levels.map(level => level.odds), [1150, 1076, 1011]);
  assert.ok(Math.abs(levels[0].stake - 7.704) < 1e-12);
  assert.equal(result.sides.under.levels.filter(level => level.book === 'kal').length, 1);
  assert.equal(result.sources.find(source => source.book === 'kal').kind, 'depth');
  assert.match(prediction.renderSide(result, 'over'), /Kalshi: top 100 levels/);
  assert.match(prediction.renderSide(result, 'under'), /Kalshi: available depth/);
  assert.doesNotMatch(prediction.renderSide(result, 'under'), /top 100 levels/);
  assert.equal(JSON.stringify(f), before);
});

test('empty, expired or invalid explicit Kalshi depth never revives the saved quote', () => {
  for (const changes of [{expires_at: stamp(0)}, {schema_version: 2}, {updated: stamp(-900001)}]) {
    const f = fixture();
    Object.assign(f.entry, changes);
    assert.equal(merged(f).sides.over.levels.some(level => level.book === 'kal'), false);
    assert.equal(merged(f).sources.find(source => source.book === 'kal').kind, 'unavailable');
  }
  const f = fixture();
  f.entry.sides[1].orders = [];
  assert.equal(merged(f).sides.over.levels.some(level => level.book === 'kal'), false);
  assert.equal(merged(f).sides.under.levels.some(level => level.book === 'kal'), true);
  f.payload.kalshiDepth[f.row.game][f.row.player] = null;
  assert.equal(merged(f).sides.over.levels.some(level => level.book === 'kal'), false);
});

test('Kalshi ATGS ladders never replace an alternate line quote', () => {
  const f = fixture();
  f.row.handicap = '1.5';
  assert.equal(inspect(f).available, false);
  assert.deepEqual(merged(f).sides.over.levels.map(level => [level.book, level.odds, level.kind]), [['kal', 900, 'top']]);
});

test('ATGS Kalshi column uses the shared orderbook formatter and retains Novig integration', () => {
  const html = fs.readFileSync(path.join(__dirname, '../atgs.html'), 'utf8');
  assert.match(html, /bookOdds_kal[^\n]*NovigDepth\.formatter\(evOddsFormatter, \{book: 'kal'\}\)/);
  assert.match(html, /bookOdds_nv[^\n]*NovigDepth\.formatter\(evOddsFormatter\)/);
});

test('fourteen-minute scorer depth remains available with its original timestamp',()=>{
  const f=fixture();
  Object.assign(f.entry,{updated:stamp(-840000),expires_at:stamp(60000)});
  assert.equal(inspect(f).available,true);
  Object.assign(f.entry,{updated:stamp(-900001),expires_at:stamp(1)});
  assert.equal(inspect(f).available,false);
});
