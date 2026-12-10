import test from 'node:test';
import assert from 'node:assert/strict';
import { quotePlan } from '../market-making-model.mjs';
const now = Date.parse('2026-12-10T18:00:00Z'), stamp = delta => new Date(now + delta).toISOString();
const row = { venue: 'kal', sides: ['away', 'home'], fair: { probabilities: [.54, .46] }, valid_until: stamp(300000), starts_at: stamp(3600000) };
const source = { book: 'kal', status: 'current', updated_at: stamp(-60000), expires_at: stamp(120000), sides: ['home', 'away'].map((side, index) => ({ side, label: side,
  levels: [{ probability: index ? .50 : .43, payout_usd: 100 }, { probability: index ? .48 : .41, payout_usd: 200 }], truncated: true })) };
const inputs = { edge_cents: 1, fee_cents: .25, step_cents: 1, payout: 100 };
test('quotes both named outcomes using side identity, separate fair values and fee reserve', () => {
  const result = quotePlan(row, source, inputs, now);
  assert.equal(result.status, 'ok'); assert.deepEqual(result.quotes.map(q => q.price), [.52, .44]);
  assert.deepEqual(result.quotes.map(q => q.side), ['away', 'home']);
  assert.equal(result.total_cash, 96.5); assert.equal(result.matched_pair_profit, 3.5);
  assert.equal(result.single_fill_max_loss, 52.25); assert.equal(result.valid_until, source.expires_at);
  assert.equal(result.quotes[0].competing_payout, 0);
});
test('does not cross an opposing offer, including sub-cent paper increments', () => {
  const moved = structuredClone(source); moved.sides[0].levels[0].probability = .485;
  const result = quotePlan(row, moved, { ...inputs, step_cents: .1 }, now);
  assert.equal(result.quotes[0].price, .514); assert.ok(result.quotes[0].price < .515);
});
test('rejects omitted fee assumptions and invalid sizing', () => {
  for (const change of [{ fee_cents: NaN }, { fee_cents: null }, { fee_cents: -1 }, { payout: 0 }, { payout: 100001 }, { step_cents: 0 }, { step_cents: .001 }, { edge_cents: 0 }, { payout: Infinity }])
    assert.equal(quotePlan(row, source, { ...inputs, ...change }, now).status, 'blocked');
  assert.equal(quotePlan(row, source, { ...inputs, fee_cents: 0 }, now).status, 'ok');
});
test('blocks missing, stale, wrong-venue, one-sided, invalid and crossed books', () => {
  for (const depth of [null, { ...source, book: 'px' }, { ...source, status: 'stale_or_expired' }, { ...source, expires_at: stamp(0) }, { ...source, updated_at: stamp(120000) },
    { ...source, sides: [{ ...source.sides[0], levels: [] }, source.sides[1]] },
    { ...source, sides: source.sides.map(side => ({ ...side, levels: [{ probability: .51, payout_usd: 100 }] })) }])
    assert.equal(quotePlan(row, depth, inputs, now).status, 'blocked');
  assert.equal(quotePlan({ ...row, valid_until: stamp(0) }, source, inputs, now).status, 'blocked');
  assert.equal(quotePlan({ ...row, starts_at: stamp(0) }, source, inputs, now).status, 'blocked');
});
test('worst-case fair estimates are not forced to sum to one and cash rounds up', () => {
  const result = quotePlan({ ...row, fair: { probabilities: [.53, .45] } }, source, { ...inputs, step_cents: .1, payout: 1.23 }, now);
  assert.equal(result.status, 'ok'); assert.ok(result.quotes[0].price <= .5175 && result.quotes[1].price <= .4375);
  assert.ok(result.quotes[0].cash >= (result.quotes[0].price + .0025) * 1.23);
  assert.ok(result.quotes.every(quote => quote.edge_cents >= inputs.edge_cents - 1e-8));
  assert.equal(quotePlan({ ...row, fair: { probabilities: [.7, .7] } }, source, inputs, now).status, 'blocked');
});
test('large fees and edge cannot create a negative or zero price', () => {
  assert.equal(quotePlan(row, source, { ...inputs, fee_cents: 40, edge_cents: 20 }, now).status, 'blocked');
});
