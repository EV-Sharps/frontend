// Public straight-contract schedule, December 9, 2026. No rebates/discounts.
// https://www.prophetx.co/lobby/t-c/trading-fees
// Archives use the Eastern snapshot day as an order-date proxy. Earlier dates
// retain the legacy modeled 2% profit commission, not verified account terms.
export const PX_TAKER_RATE = .025;
export function usesProphetXTakerFee(date) {
  const value = date instanceof Date ? date.toISOString() : date;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    const stamp = Date.parse(value.length === 10 ? `${value}T00:00:00-05:00`
      : /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? value : `${value}-05:00`);
    if (Number.isFinite(stamp) && stamp < Date.parse('2026-12-09T00:00:00-05:00')) return false;
  }
  return true;
}
export function prophetxNetDecimal(decimal, date) {
  if (!usesProphetXTakerFee(date)) return 1 + (decimal - 1) * .98;
  const p = 1 / decimal;
  return 1 / (p + PX_TAKER_RATE * p * (1 - p));
}
// Single-fill estimate; actual partial fills carry a sub-cent remainder.
export const prophetxFillFee = (stake, probability) =>
  Math.floor(stake * PX_TAKER_RATE * (1 - probability) * 100 + .5 + 1e-9) / 100;
