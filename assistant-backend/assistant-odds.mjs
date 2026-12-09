import { prophetxNetDecimal } from '../prophetx_fees.mjs';
// Match the odds pages' devig and fee math; do not derive EV from historical hit rates.
export { marketCode, oddsDataset } from './assistant-datasets.mjs';
const zone = 'America/New_York';
const eastern = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const partsAt = value => Object.fromEntries(eastern.formatToParts(new Date(value)).map(part => [part.type, part.value]));
export const MAX_QUOTE_AGE_MINUTES = 10;
const bettingBooks = new Set(['circa', 'pn', 'fd', 'dk', 'b365', 'espn', 'mgm', 'bol', 'fn', 'hr',
  'hr_az', 'hr_oh', 'bv', 'cz', 'fl', 'br', 'kambi', 're', 'kal', 'nv', 'poly', 'px']);
const bookAliases = Object.freeze({ draftkings: 'dk', fanduel: 'fd', bet365: 'b365', pinnacle: 'pn',
  betmgm: 'mgm', betonline: 'bol', fanatics: 'fn', hardrock: 'hr', bovada: 'bv', caesars: 'cz',
  fliff: 'fl', betrivers: 'br', rebet: 're', kalshi: 'kal', novig: 'nv', polymarket: 'poly', prophetx: 'px',
  espnbet: 'espn', thescore: 'espn', thescorebet: 'espn' });
export const BETTING_BOOK_NAMES = Object.freeze(['best', ...bettingBooks, ...Object.keys(bookAliases)]);
export const REFERENCE_BOOK_LABELS = Object.freeze({ circa: 'Circa', pn: 'Pinnacle',
  nv: 'Novig', kal: 'Kalshi', poly: 'Polymarket', px: 'ProphetX' });
export const REFERENCE_BOOK_NAMES = Object.freeze([...Object.keys(REFERENCE_BOOK_LABELS),
  ...Object.keys(bookAliases).filter(name => Object.hasOwn(REFERENCE_BOOK_LABELS, bookAliases[name]))]);

function bookCode(value) {
  const name = String(value).trim().toLowerCase();
  return Object.hasOwn(bookAliases, name.replace(/[\s_-]+/g, ''))
    ? bookAliases[name.replace(/[\s_-]+/g, '')] : name;
}

export function referenceBookCode(value) {
  const code = bookCode(value);
  if (!Object.hasOwn(REFERENCE_BOOK_LABELS, code)) throw new Error('Unsupported reference book; use circa, pn, nv, kal, poly or px.');
  return code;
}

export function bettingBookCode(value = 'best') {
  const code = bookCode(value);
  if (code !== 'best' && !bettingBooks.has(code)) throw new Error('Unsupported betting book; use a supported sportsbook code such as dk for DraftKings.');
  return code;
}

export function easternDay(value) {
  const p = partsAt(value);
  return `${p.year}-${p.month}-${p.day}`;
}

export function feedTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
  if (/(Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  // Legacy scraper timestamps without an offset are New York wall time.
  const wall = Date.parse(value + 'Z');
  if (!Number.isFinite(wall)) return null;
  let ms = wall;
  for (let i = 0; i < 3; i++) {
    const p = partsAt(ms);
    const local = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    ms = wall - (local - Math.floor(ms / 1000) * 1000);
  }
  return ms;
}

export function gameTiming(feed, row, now) {
  const start = feedTimestamp(feed.times?.[row.game]);
  return { date: row.dt ?? null, date_timezone: zone,
    starts_at: start === null ? null : new Date(start).toISOString(),
    game_status: start === null ? 'unknown_start' : start > now ? 'upcoming' : 'started' };
}

export function feedClock(now) {
  return { as_of: new Date(now).toISOString(), local_date: easternDay(now), timezone: zone,
    date_note: 'Game dates use America/New_York. A UTC update on the following date does not make a game stale. Use starts_at and quote ages.' };
}

function decimal(value) {
  if (!['number', 'string'].includes(typeof value) || !/^[+-]?\d+(?:\.\d+)?$/.test(String(value).trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) >= 100 && Math.abs(n) < 100000 ? 1 + (n > 0 ? n / 100 : 100 / -n) : null;
}
const american = dec => dec >= 2 ? (dec - 1) * 100 : -100 / (dec - 1);
function pair(value) {
  const parts = typeof value === 'string' || typeof value === 'number' ? String(value).split('/') : [];
  if (parts.length > 2) return [null, null];
  return [0, 1].map(index => decimal(parts[index]) === null ? null : Number(parts[index]));
}

// Acklam inverse CDF and erf approximation, as used by shared.js/getProbit.
function inverseNormalCDF(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.3577518672690, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const polynomial = (coefficients, x) => coefficients.reduce((sum, coefficient) => sum * x + coefficient, 0);
  if (p < .02425 || p > 1 - .02425) {
    const q = Math.sqrt(-2 * Math.log(p < .02425 ? p : 1 - p));
    return (p < .02425 ? 1 : -1) * polynomial(c, q) / polynomial([...d, 1], q);
  }
  const q = p - .5, r = q * q;
  return polynomial(a, r) * q / polynomial([...b, 1], r);
}
function normalCDF(value) {
  const x = Math.abs(value / Math.SQRT2), t = 1 / (1 + .3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - .284496736) * t + .254829592) * t * Math.exp(-x * x);
  return .5 * (1 + (value < 0 ? -1 : 1) * erf);
}

export function fairProbability(quote, under = false, method = 'worst') {
  const sides = pair(quote);
  if (sides.includes(null)) return null;
  const p = 1 / decimal(sides[under ? 1 : 0]), q = 1 / decimal(sides[under ? 0 : 1]);
  const margin = p + q - 1;
  if (margin < -.005 || margin > .30) return null;
  let x = p, y = q;
  for (let i = 0; Math.abs(x + y - 1) > 1e-8 && i < 50; i++) {
    const k = Math.log(2) / Math.log(2 / (x + y));
    x = x ** k; y = y ** k;
  }
  const estimates = { mult: p / (p + q), add: p - margin / 2, power: x,
    probit: normalCDF((inverseNormalCDF(p) - inverseNormalCDF(q)) / 2) };
  const result = method === 'worst' ? Math.min(estimates.power, estimates.mult, estimates.add) : estimates[method];
  return Number.isFinite(result) && result > 0 && result < 1 ? result : null;
}

export function effectivePrice(odds, book, date) {
  const dec = decimal(odds);
  if (dec === null) return null;
  if (book === 'px') return Math.floor(american(prophetxNetDecimal(dec, date)));
  const rate = book === 'kal' ? .07 : book === 'nv' && (!date || date >= '2026-12-01') ? .03 : 0;
  const p = 1 / dec;
  return rate ? Math.floor(american(1 / (p + rate * p * (1 - p)))) : Number(odds);
}

export function quoteTiming(feed, book, now) {
  const ms = feedTimestamp(typeof feed.updated === 'object' ? feed.updated?.[book] : feed.updated);
  const age = ms === null ? null : (now - ms) / 60000;
  return { updated_at: ms === null ? null : new Date(ms).toISOString(),
    age_minutes: age === null ? null : Math.round(age * 10) / 10,
    fresh: age !== null && age >= -1 && age <= MAX_QUOTE_AGE_MINUTES };
}

export function searchPositiveEV(feed, args, now = Date.now()) {
  if (!Array.isArray(feed?.data)) throw new Error('Invalid odds feed');
  args = { ...args, reference_book: referenceBookCode(args.reference_book), betting_book: bettingBookCode(args.betting_book) };
  const rows = [], skipped = {};
  const skip = reason => { skipped[reason] = (skipped[reason] || 0) + 1; };
  const reference = quoteTiming(feed, args.reference_book, now);
  for (const row of feed.data) {
    const under = row.under === true || row.under === 'true' || Number(row.ouIdx) === 1;
    if (row.prop !== args.prop || args.player && !String(row.player || '').toLowerCase().includes(args.player.toLowerCase())
      || args.side !== 'either' && under !== (args.side === 'under')) continue;
    // Some sport feeds also contain team markets whose sides are not over/under.
    if (!row.player) { skip('unsupported_team_market'); continue; }
    const timing = gameTiming(feed, row, now), line = Number(row.handicap);
    if (row.blurred || args.reference_book === 'circa' && row.circa_blurred) { skip('restricted_quote'); continue; }
    if (timing.game_status !== 'upcoming') { skip(timing.game_status); continue; }
    if (row.dt && row.dt !== easternDay(Date.parse(timing.starts_at))) { skip('mismatched_game_date'); continue; }
    // Integer lines can push; do not apply binary EV without a push probability.
    if (!(line >= .5 && Number.isSafeInteger(line * 2) && line % 1 === .5)) { skip('unsupported_push_line'); continue; }
    if (!reference.fresh) { skip('stale_or_undated_reference'); continue; }
    const referenceQuote = row.bookOdds?.[args.reference_book];
    const probability = fairProbability(referenceQuote, under, args.method);
    if (probability === null) { skip('missing_or_invalid_two_sided_reference'); continue; }
    const offers = [];
    for (const [book, quote] of Object.entries(row.bookOdds || {})) {
      if (!bettingBooks.has(book) || book === args.reference_book || book === 'circa' && row.circa_blurred
        || (args.betting_book === 'best' ? ['pn', 'circa'].includes(book) : book !== args.betting_book)) continue;
      const raw = pair(quote)[under ? 1 : 0], updated = quoteTiming(feed, book, now);
      const liquidity = row.liquidity?.[book]?.[under ? 1 : 0];
      if (raw === null || !updated.fresh || liquidity != null && String(liquidity).trim() !== '' && Number(liquidity) === 0) continue;
      const price = effectivePrice(raw, book, book === 'px' ? new Date(now).toISOString() : row.dt), dec = decimal(price);
      if (dec === null) continue;
      offers.push({ betting_book: book, odds: price, raw_odds: raw, fee_adjusted: price !== raw,
        updated_at: updated.updated_at, age_minutes: updated.age_minutes, ev_percent: (probability * dec - 1) * 100 });
    }
    offers.sort((a, b) => b.ev_percent - a.ev_percent);
    if (!offers.length) { skip('no_fresh_betting_price'); continue; }
    const best = offers[0];
    const displayedEV = Math.round(best.ev_percent * 100) / 100;
    if (displayedEV <= 0 || best.ev_percent < args.minimum_ev) { skip('below_minimum_ev'); continue; }
    rows.push({ player: row.player, game: row.game, team: row.team, market: row.prop, line,
      side: under ? 'under' : 'over', ...timing, ...best,
      ev_percent: displayedEV, fair_odds: Math.round(american(1 / probability)),
      fair_probability_percent: Math.round(probability * 10000) / 100,
      reference_book: args.reference_book, reference_prices_over_under: referenceQuote,
      reference_updated_at: reference.updated_at, reference_age_minutes: reference.age_minutes });
  }
  rows.sort((a, b) => b.ev_percent - a.ev_percent || String(a.player).localeCompare(String(b.player)));
  return { ...feedClock(now), filters: args, method: args.method, max_quote_age_minutes: MAX_QUOTE_AGE_MINUTES,
    total_matches: rows.length, rows: rows.slice(0, args.limit), skipped,
    interpretation: 'EV is estimated from the named reference book at the same line and side, not hit rates. Best selects one fee-adjusted betting price per row, excluding Circa and Pinnacle by default. Only player props, upcoming games, fresh quotes and half-point lines qualify. Missing opposite reference prices are not inferred. Recheck prices before betting.' };
}
