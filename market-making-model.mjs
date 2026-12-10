// Paper calculations in dollars per $1 binary payout. No venue order-size or tick assumptions.
const number = value => typeof value === 'number' && Number.isFinite(value);
const centsUp = value => Math.ceil((value - 1e-9) * 100) / 100;
export function quotePlan(row, source, inputs, now = Date.now()) {
  const blocked = reason => ({ status: 'blocked', reason });
  if (!row || !source || source.status !== 'current' || source.book !== row.venue) return blocked('Current depth for this venue is required.');
  const until = Math.min(Date.parse(row.valid_until), Date.parse(row.starts_at), Date.parse(source.expires_at), Date.parse(source.updated_at) + 900000);
  if (!Number.isFinite(until) || now >= until || Date.parse(source.updated_at) > now + 60000) return blocked('These quotes expired. Refresh the market before saving a draft.');
  const { edge_cents: edge, fee_cents: fee, step_cents: step, payout } = inputs;
  if (![edge, fee, step, payout].every(number) || edge <= 0 || edge > 50 || fee < 0 || fee > 50 || step < .01 || step > 5 || payout < 1 || payout > 100000)
    return blocked('Enter a positive edge, an explicit fee reserve (zero is allowed), a 0.01–5¢ paper increment, and $1–$100,000 payout per side.');
  if (!Array.isArray(row.sides) || row.sides.length !== 2 || !Array.isArray(row.fair?.probabilities) || row.fair.probabilities.length !== 2 ||
      !row.fair.probabilities.every(p => number(p) && p > 0 && p < 1) || row.fair.probabilities.reduce((a, b) => a + b, 0) > 1.000001)
    return blocked('Valid binary fair values are required.');
  const sides = row.sides.map(side => source.sides?.find(item => item.side === side));
  if (sides.some(side => !side?.levels?.length || side.levels.some(level => !number(level.probability) || level.probability <= 0 || level.probability >= 1 || !number(level.payout_usd) || level.payout_usd <= 0)))
    return blocked('Both outcomes need captured resting bids to check for crossing.');
  const bids = sides.map(side => Math.max(...side.levels.map(level => level.probability)));
  if (bids[0] + bids[1] >= 1 - 1e-10) return blocked('The captured book is locked or crossed. Refresh before quoting.');
  const tick = step / 100;
  const quotes = sides.map((side, index) => {
    const fair = row.fair.probabilities[index], ask = 1 - bids[1 - index];
    const feeReserve = centsUp(fee / 100 * payout);
    // Enforce the requested net edge after conservative cash/fee rounding too.
    const maxCash = Math.floor(((fair - edge / 100) * payout + 1e-9) * 100) / 100;
    const maxFairTicks = Math.floor((Math.min(fair - (edge + fee) / 100, (maxCash - feeReserve) / payout) + 1e-12) / tick);
    const maxPassiveTicks = Math.ceil((ask - 1e-12) / tick) - 1;
    const price = Math.round(Math.min(maxFairTicks, maxPassiveTicks) * tick * 1e8) / 1e8;
    const cost = centsUp(price * payout);
    return { side: side.side, label: side.label, price, fair, best_bid: bids[index], best_ask: ask,
      edge_cents: (fair - (cost + feeReserve) / payout) * 100, cash: cost + feeReserve, cost, fee_reserve: feeReserve,
      position: price > bids[index] + 1e-10 ? 'Improves captured bid' : Math.abs(price - bids[index]) < 1e-10 ? 'Joins captured bid' : 'Behind captured bid',
      competing_payout: side.levels.filter(level => level.probability >= price - 1e-10).reduce((sum, level) => sum + level.payout_usd, 0),
      depth_truncated: side.truncated };
  });
  if (quotes.some(quote => quote.price <= 0 || quote.price >= 1 || quote.price >= quote.best_ask || quote.edge_cents < edge - 1e-8))
    return blocked('No passive price fits the edge, fee reserve and paper increment.');
  const cash = quotes.reduce((sum, quote) => sum + quote.cash, 0);
  return { status: 'ok', quotes, payout, total_cash: cash, matched_pair_profit: payout - cash,
    single_fill_max_loss: Math.max(...quotes.map(quote => quote.cash)), valid_until: new Date(until).toISOString(),
    inputs: { ...inputs }, fee_model: 'user_entered_flat_reserve_per_payout_unit',
    note: 'Indicative paper bids, not submitted orders. Equal fills on both outcomes assume identical binary settlement. One-sided fills can lose the full cash committed to that side. Shown competing volume is not your queue position.' };
}
