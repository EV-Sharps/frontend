const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const context = vm.createContext({Date, URL, Intl});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'sharp-money.js'), 'utf8'), context);
const {metricForOffer} = context.SharpMoney;
const NOW = Date.parse('2026-12-08T18:00:00Z');
const stamp = offset => new Date(NOW + offset).toISOString();

for (const book of ['nv', 'kal', 'px']) {
  test(`Sharp Money accepts ${book} depth for fifteen minutes while book quotes retain their own limit`, () => {
    const row = {startsAt: stamp(3600000)};
    const venue = {book, supportStake: 100, oppositeStake: 300, levels: 1,
      updated: stamp(-840000), expiresAt: stamp(60000)};
    const offer = {book: 'fd', odds: 400, updated: stamp(-30000),
      expiresAt: stamp(60000), venues: [venue]};
    assert.equal(metricForOffer(row, offer, {}, NOW).supportStake, 100);
    assert.equal(metricForOffer(row, offer, {}, NOW + 59999).supportStake, 100);
    assert.equal(metricForOffer(row, offer, {}, NOW + 60000), null);
    assert.equal(metricForOffer(row, offer, {freshness: 300}, NOW), null);
    assert.equal(metricForOffer(row, {...offer, updated: stamp(-300001)}, {}, NOW), null);
    assert.equal(metricForOffer(row, {...offer, venues: [{...venue, updated: stamp(1)}]}, {}, NOW), null);
  });
}

function depthReport() {
  const venue = (book, supportStake, oppositeStake) => ({
    book, supportStake, oppositeStake, levels: 1, updated: stamp(-30000), expiresAt: stamp(60000)
  });
  const offer = (book, odds, ...venues) => ({
    book, odds, venues, updated: stamp(-30000), expiresAt: stamp(60000)
  });
  const row = {sport: 'nhl', prop: 'atgs', player: 'test scorer', game: 'tor @ sea',
    line: 0.5, startsAt: stamp(3600000)};
  return {
    schemaVersion: 1, generatedAt: stamp(-1000), expiresAt: stamp(60000), coverage: [], sports: ['nhl'],
    data: [
      {...row, side: 'over', offers: [
        offer('dk', 900, venue('nv', 100, 700)),
        offer('fd', 800, venue('kal', 100, 620.12), venue('nv', 100, 299.88), venue('px', 20, 80))
      ]},
      {...row, side: 'under', offers: [offer('fd', -700, venue('px', 400, 50))]}
    ]
  };
}

test('Opposite depth filters before selecting the highest eligible sportsbook price', () => {
  const select = filters => context.SharpMoney.selectRows(depthReport(), filters, NOW);
  assert.equal(select({})[0].offer.book, 'dk');
  assert.equal(select({sort: 'support'})[0].row.side, 'under');
  assert.equal(select({side: 'under'})[0].offer.oppositeStake, 50);
  const matches = select({side: 'over', depth: 1000});
  assert.equal(matches.length, 1);
  assert.equal(matches[0].offer.book, 'fd');
  assert.equal(matches[0].offer.oppositeStake, 1000);
  assert.equal(matches[0].offer.supportStake, 220);
  for (const depth of [1001, -1, NaN, Infinity]) assert.equal(select({depth}).length, 0);
});

test('An excluded or expired venue never contributes to the opposite depth minimum', () => {
  const report = depthReport();
  const select = filters => context.SharpMoney.selectRows(report, {book: 'fd', side: 'over', ...filters}, NOW);
  assert.equal(select({exchange: 'kal'})[0].offer.oppositeStake, 620.12);
  assert.equal(select({exchange: 'kal', depth: 621}).length, 0);
  assert.equal(select({exchange: 'px', support: 0})[0].offer.oppositeStake, 80);
  report.data[0].offers[1].venues[2].expiresAt = stamp(0);
  assert.equal(select({depth: 921}).length, 0);
  assert.equal(select({})[0].offer.oppositeStake, 920);
});
