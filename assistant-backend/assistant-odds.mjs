import { rowDueFields } from './assistant-due.mjs';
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
  espnbet: 'espn', thescore: 'espn', thescorebet: 'espn', hardrockaz: 'hr_az', hardrockoh: 'hr_oh' });
export const BETTING_BOOK_NAMES = Object.freeze(['best', ...bettingBooks, ...Object.keys(bookAliases)]);
export const REFERENCE_BOOK_LABELS = Object.freeze({ circa: 'Circa', pn: 'Pinnacle',
  nv: 'Novig', kal: 'Kalshi', poly: 'Polymarket', px: 'ProphetX',
  fd: 'FanDuel', dk: 'DraftKings', b365: 'bet365', espn: 'ESPN BET', mgm: 'BetMGM',
  bol: 'BetOnline', fn: 'Fanatics', hr: 'Hard Rock', hr_az: 'Hard Rock AZ', hr_oh: 'Hard Rock OH',
  bv: 'Bovada', cz: 'Caesars', fl: 'Fliff', br: 'BetRivers', kambi: 'Kambi', re: 'Rebet' });
export const REFERENCE_BOOK_NAMES = Object.freeze([...Object.keys(REFERENCE_BOOK_LABELS),
  ...Object.keys(bookAliases).filter(name => Object.hasOwn(REFERENCE_BOOK_LABELS, bookAliases[name]))]);

function bookCode(value) {
  const name = String(value).trim().toLowerCase();
  return Object.hasOwn(bookAliases, name.replace(/[\s_-]+/g, ''))
    ? bookAliases[name.replace(/[\s_-]+/g, '')] : name;
}

export function referenceBookCode(value) {
  const code = bookCode(value);
  if (!/^[a-z0-9][a-z0-9_]{0,31}$/.test(code) || ['best', 'mkt', 'constructor', 'prototype', '__proto__'].includes(code))
    throw new DevigInputError('Use a bookOdds feed code, a book name, or a + separated blend. Discover available codes with get_available_markets.');
  return code;
}

export class DevigInputError extends Error {}

// Labels are conveniences, never a whitelist: new bookOdds keys work immediately.
export const referenceBookLabel = code => REFERENCE_BOOK_LABELS[code] || code;
export function referenceSpec(args) {
  if (typeof args.reference_book !== 'string' || args.reference_book.length > 800)
    throw new DevigInputError('Supply a reference book or blend, for example circa+pn+espn.');
  const parts = args.reference_book.trim().replace(/^only\+/i, '').split(';');
  const books = parts[0].split('+').map(referenceBookCode);
  if (parts.length > 2 || books.length > 24 || new Set(books).size !== books.length)
    throw new DevigInputError('Use at most 24 distinct reference books; aliases of the same book cannot be repeated.');
  if (parts.length === 2 && args.reference_weights !== undefined)
    throw new DevigInputError('Specify weights either after a semicolon or in reference_weights, not both.');
  const inline = parts[1]?.split('+');
  const weights = inline ? inline.map(value => value.trim() ? Number(value) : NaN)
    : args.reference_weights ?? books.map(() => 1);
  if (!Array.isArray(weights) || weights.length !== books.length
    || weights.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000000)
    || !weights.some(value => value > 0))
    throw new DevigInputError('Supply one finite nonnegative weight per reference, with at least one positive weight.');
  return { books, weights: [...weights], key: books.join('+'), label: books.map(referenceBookLabel).join(' + ') };
}

export function normalizeEVArgs(args) {
  const spec = referenceSpec(args);
  return { ...args, reference_book: spec.key, reference_weights: spec.weights,
    betting_book: bettingBookCode(args.betting_book), method: args.method ?? 'worst',
    side: args.side ?? (['atgs', 'attd', 'hr'].includes(args.prop) ? 'over' : 'either'),
    one_sided: args.one_sided ?? 'site', reference_policy: args.reference_policy ?? 'available',
    minimum_ev: args.minimum_ev ?? 0, limit: args.limit ?? 8, offset: args.offset ?? 0 };
}

export function availableReferenceBooks(feed, prop) {
  const books = new Set();
  for (const row of feed.data || []) {
    if (!row.player || row.blurred || prop && row.prop !== prop) continue;
    for (const [book, quote] of Object.entries(row.bookOdds || {})) {
      if (book === 'circa' && row.circa_blurred || !pair(quote).some(price => price !== null)) continue;
      try { if (referenceBookCode(book) === book) books.add(book); } catch {}
    }
  }
  return Object.fromEntries([...books].sort().map(book => [book, referenceBookLabel(book)]));
}

export function referenceUpdates(feed, args) {
  return Object.fromEntries(referenceSpec(args).books.map(book =>
    [book, typeof feed.updated === 'object' ? feed.updated?.[book] ?? null : feed.updated ?? null]));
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

// Match shared.js/getFV and averageDevigs. An estimated opposite price is
// calculation metadata, never an executable under quote or order-book depth.
export function referenceProbability(quote, under = false, method = 'worst', oneSided = 'site') {
  const prices = pair(quote);
  if (prices.every(price => price !== null)) {
    const probability = fairProbability(quote, under, method);
    return probability === null ? null : { probability, basis: 'paired_prices' };
  }
  if (oneSided !== 'site' || String(quote).includes('/') || prices[0] === null) return null;
  const over = Math.trunc(prices[0]), p = 1 / decimal(over);
  if (under) return { probability: 1 - p, basis: 'site_complement_of_raw_over' };
  const vig = .07 >= p ? Math.max(p - .01, 0) : .07;
  const q = 1 + vig - p;
  if (!(q > 0 && q < 1)) return null;
  const opposite = Math.trunc(over > 0 ? 100 * q / (q - 1) : (100 - 100 * q) / q);
  const probability = fairProbability(`${over}/${opposite}`, false, method);
  return probability === null ? null : { probability, basis: 'site_estimated_opposite',
    assumed_overround: vig, estimated_opposite_odds: opposite };
}

function blendReference(row, feed, args, spec, now) {
  const used = [], excluded = [];
  for (const [index, book] of spec.books.entries()) {
    const weight = spec.weights[index];
    if (!weight) continue;
    const timing = quoteTiming(feed, book, now);
    const quote = Object.hasOwn(row.bookOdds || {}, book) ? row.bookOdds[book] : null;
    const estimate = referenceProbability(quote, row.under === true || row.under === 'true' || Number(row.ouIdx) === 1,
      args.method, args.one_sided);
    const reason = book === 'circa' && row.circa_blurred ? 'restricted_quote'
      : !timing.fresh ? 'stale_or_undated_reference'
      : !estimate ? args.one_sided === 'exclude' ? 'missing_or_invalid_two_sided_reference' : 'missing_or_invalid_reference' : null;
    if (reason) { excluded.push({ book, reason }); continue; }
    used.push({ book, weight, raw_prices_over_under: quote, ...estimate,
      updated_at: timing.updated_at, age_minutes: timing.age_minutes });
  }
  if (!used.length || args.reference_policy === 'all' && excluded.length)
    return { excluded, reason: spec.books.length === 1 ? excluded[0]?.reason : !used.length ? 'no_usable_reference' : 'incomplete_reference_blend' };
  const total = used.reduce((sum, item) => sum + item.weight, 0);
  const probability = used.reduce((sum, item) => sum + item.weight * item.probability, 0) / total;
  const oldest = used.reduce((a, b) => a.updated_at < b.updated_at ? a : b);
  return { probability, used: used.map(({ probability, ...item }) => ({ ...item,
    normalized_weight: item.weight / total, fair_probability_percent: probability * 100 })), excluded,
    updated_at: oldest.updated_at, age_minutes: oldest.age_minutes };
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
  args = normalizeEVArgs(args);
  const spec = referenceSpec(args);
  const rows = [], skipped = {};
  const skip = reason => { skipped[reason] = (skipped[reason] || 0) + 1; };
  const referenceExclusions = {};
  for (const row of feed.data) {
    const under = row.under === true || row.under === 'true' || Number(row.ouIdx) === 1;
    if (row.prop !== args.prop || args.player && !String(row.player || '').toLowerCase().includes(args.player.toLowerCase())
      || args.side !== 'either' && under !== (args.side === 'under')) continue;
    // Some sport feeds also contain team markets whose sides are not over/under.
    if (!row.player) { skip('unsupported_team_market'); continue; }
    const timing = gameTiming(feed, row, now), line = Number(row.handicap);
    if (row.blurred) { skip('restricted_quote'); continue; }
    if (timing.game_status !== 'upcoming') { skip(timing.game_status); continue; }
    if (row.dt && row.dt !== easternDay(Date.parse(timing.starts_at))) { skip('mismatched_game_date'); continue; }
    // Integer lines can push; do not apply binary EV without a push probability.
    if (!(line >= .5 && Number.isSafeInteger(line * 2) && line % 1 === .5)) { skip('unsupported_push_line'); continue; }
    const reference = blendReference(row, feed, args, spec, now);
    for (const { book, reason } of reference.excluded) {
      referenceExclusions[book] ||= {};
      referenceExclusions[book][reason] = (referenceExclusions[book][reason] || 0) + 1;
    }
    if (reference.reason) { skip(reference.reason); continue; }
    const probability = reference.probability;
    const offers = [];
    for (const [book, quote] of Object.entries(row.bookOdds || {})) {
      if (!bettingBooks.has(book) || (spec.books.length === 1 && book === spec.books[0]) || book === 'circa' && row.circa_blurred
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
      side: under ? 'under' : 'over', ...timing, ...best, ...rowDueFields(row),
      ev_percent: displayedEV, fair_odds: Math.round(american(1 / probability)),
      fair_probability_percent: Math.round(probability * 10000) / 100,
      reference_book: args.reference_book, reference_prices_over_under: spec.books.length === 1
        ? reference.used[0].raw_prices_over_under : Object.fromEntries(reference.used.map(item => [item.book, item.raw_prices_over_under])),
      reference_details: reference.used, excluded_references: reference.excluded,
      betting_book_in_reference: reference.used.some(item => item.book === best.betting_book),
      reference_updated_at: reference.updated_at, reference_age_minutes: reference.age_minutes });
  }
  rows.sort((a, b) => b.ev_percent - a.ev_percent || String(a.player).localeCompare(String(b.player)));
  const report = { ...feedClock(now), filters: args, method: args.method, max_quote_age_minutes: MAX_QUOTE_AGE_MINUTES,
    available_reference_books: availableReferenceBooks(feed, args.prop), reference_exclusions: referenceExclusions,
    total_matches: rows.length, rows: rows.slice(args.offset, args.offset + args.limit), skipped,
    interpretation: 'Each raw reference is devigged before weighting fair probabilities. Available mode renormalizes usable weights; all mode requires every positive-weight reference. Site one-sided over estimates use the website overround rule (normally 7%); one-sided under references use the complement of raw over probability. These assumptions are labeled, never offered under prices. Explicit blends can contain the betting book, as on the site; betting_book_in_reference identifies this. Best excludes Circa/Pinnacle by default. Only upcoming half-point player props with fresh quotes qualify; do not infer push probabilities or missing offers.' };
  // Larger blends need more provenance. Paginate rather than failing the MCP text limit.
  while (report.rows.length > 1 && Buffer.byteLength(JSON.stringify(report)) > 15000) report.rows.pop();
  report.returned_count = report.rows.length;
  report.next_offset = args.offset + report.rows.length < rows.length ? args.offset + report.rows.length : null;
  return report;
}
