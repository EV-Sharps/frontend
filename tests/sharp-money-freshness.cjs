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
