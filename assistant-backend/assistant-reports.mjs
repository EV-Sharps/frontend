import { feedClock, feedTimestamp } from './assistant-odds.mjs';
import { HISTORY_SPORTS } from './assistant-datasets.mjs';
import { stableKey } from './assistant-cache.mjs';

const finite = value => typeof value === 'number' && Number.isFinite(value);
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const round = value => Math.round(value * 100) / 100;

export function searchRecommendations(report, args, now = Date.now()) {
  const c = report.criteria, generated = feedTimestamp(report.generated_at);
  if (!Array.isArray(report.picks) || !c || generated === null || !date(report.date) || typeof c.timezone !== 'string'
    || ![c.max_age_minutes, c.min_minutes_to_start, c.min_references].every(finite)
    || c.max_age_minutes <= 0 || c.min_minutes_to_start < 0 || c.min_references < 1) throw new Error('Invalid recommendations report');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: c.timezone,
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(now)).map(p => [p.type, p.value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`, elapsed = (now - generated) / 60000;
  const current = report.date === today && elapsed >= 0 && elapsed <= c.max_age_minutes;
  let expired = 0;
  const matches = report.picks.filter(pick => {
    if (args.sport && pick.sport !== args.sport || args.book && pick.book !== args.book || args.prop && pick.prop !== args.prop
      || args.player && !String(pick.player || '').toLowerCase().includes(args.player.toLowerCase())) return false;
    const quote = feedTimestamp(pick.quote_updated), start = feedTimestamp(pick.start);
    const ages = Object.values(pick.reference_age_minutes || {});
    const valid = current && quote !== null && start !== null && quote <= now
      && (now - quote) / 60000 <= c.max_age_minutes && start > now + c.min_minutes_to_start * 60000
      && ages.length >= c.min_references && ages.every(age => finite(age) && age >= 0 && age + elapsed <= c.max_age_minutes);
    if (!valid) { expired++; return false; }
    return finite(pick.ev) && finite(pick.floor_ev) && finite(pick.odds) && pick.ev >= args.minimum_ev;
  }).sort((a, b) => b.floor_ev - a.floor_ev || b.ev - a.ev || String(a.player).localeCompare(String(b.player)));
  return { ...feedClock(now), snapshot: report.snapshot, generated_at: report.generated_at,
    filters: args, total_matches: matches.length, expired_matches: expired,
    criteria: { minimum_ev: c.min_ev, minimum_floor_ev: c.min_floor_ev, minimum_references: c.min_references,
      max_age_minutes: c.max_age_minutes, min_minutes_to_start: c.min_minutes_to_start, timezone: c.timezone },
    rows: matches.slice(0, args.limit).map(pick => ({ sport: pick.sport, player: pick.player, game: pick.game,
      market: pick.prop, line: pick.handicap, side: pick.under ? 'under' : 'over', book: pick.book,
      odds: pick.odds, net_decimal_after_fees: pick.net_decimal, ev_percent: round(pick.ev),
      floor_ev_percent: round(pick.floor_ev), fair_odds: pick.fair_odds,
      reference_books: pick.reference_books, quote_updated_at: pick.quote_updated,
      quote_age_minutes: round((now - feedTimestamp(pick.quote_updated)) / 60000), starts_at: pick.start,
      liquidity: pick.liquidity, reasons: Array.isArray(pick.reasons) ? pick.reasons.slice(0, 5) : [] })),
    interpretation: 'These are the published screened recommendations, sorted by floor EV then EV. This is a selected subset of offers, not an exhaustive odds search. A play at multiple books represents alternatives. Freshness and the build’s start-time buffer are rechecked for this request.' };
}

const dimensions = ['date', 'book', 'prop', 'reference', 'method', 'odds_band', 'share_odds_bucket'];
const metrics = ['selected', 'wins', 'losses', 'pushes', 'pending', 'ungraded', 'profit_units', 'ev_sum'];
const kelly = ['kelly_stake_units', 'kelly_profit_units'];
const hits = ['best_hit', 'highest_odds_hit', 'lowest_odds_hit'];
const bad = () => { throw new Error('Invalid published devig results'); };

// Same exact decimal reference identity as the results page. Equivalent ordering
// or weights must not double count a strategy, including across report parts.
function referenceKey(id) {
  if (typeof id !== 'string') return null;
  const [bookText, weightText, extra] = id.split(';'), books = bookText.split('+').map(value => value.trim().toLowerCase());
  if (extra !== undefined || books.some(book => !/^[a-z][a-z0-9_]*$/.test(book)) || new Set(books).size !== books.length) return null;
  const tokens = weightText === undefined ? books.map(() => '1') : weightText.split('+');
  if (tokens.length !== books.length) return null;
  const values = [];
  for (const raw of tokens) {
    const token = raw.trim(), match = /^(\d+(?:\.\d*)?|\.\d+)(?:e(-?\d+))?$/i.exec(token);
    if (!match || token.length > 100 || !Number.isFinite(Number(token)) || Number(token) <= 0 || Math.abs(Number(match[2] || 0)) > 400) return null;
    values.push({ amount: BigInt(match[1].replace('.', '')), scale: (match[1].split('.')[1] || '').length - Number(match[2] || 0) });
  }
  const scale = Math.max(...values.map(value => value.scale)), weights = values.map(value => value.amount * 10n ** BigInt(scale - value.scale));
  const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; }, divisor = weights.reduce(gcd);
  return books.map((book, i) => [book, String(weights[i] / divisor)]).sort((a, b) => a[0].localeCompare(b[0]))
    .map(([book, weight]) => `${book}:${weight}`).join('|');
}

function validateHeader(report, sport) {
  if (![1, 2].includes(report?.version) || report.sport !== sport || !date(report.window?.start) || !date(report.window?.end)
    || report.window.start > report.window.end || !Array.isArray(report.references) || !Array.isArray(report.methods)
    || !Array.isArray(report.cells) || report.best_cells !== undefined && !Array.isArray(report.best_cells)) bad();
  return report;
}
function metadata(report) {
  const { version, cell_encoding, cell_fields, cell_dictionaries, hit_table, cells, best_cells, opening_report, ...rest } = report;
  return stableKey(rest);
}

function* matchingCells(report, args, start, end) {
  const numericFields = report.kelly_version === 1 ? [...metrics, ...kelly] : metrics;
  const match = cell => cell.date >= start && cell.date <= end && cell.book === args.book
    && cell.method === args.method && (!args.prop || cell.prop === args.prop);
  const validate = cell => {
    if (!date(cell.date) || dimensions.slice(0, 6).some(key => typeof cell[key] !== 'string')
      || numericFields.some(key => !finite(cell[key]))
      || ['selected', 'wins', 'losses', 'pushes', 'pending', 'ungraded'].some(key => cell[key] < 0)
      || report.kelly_version === 1 && cell.kelly_stake_units < 0) bad();
    return cell;
  };
  if (report.version === 1) {
    for (const rows of [report.cells, report.best_cells || []]) for (const cell of rows) if (match(cell)) yield validate(cell);
    return;
  }
  const expected = [...dimensions, ...numericFields, ...hits], hitStart = dimensions.length + numericFields.length;
  if (report.cell_encoding !== 'indexed-v1' || stableKey(report.cell_fields) !== stableKey(expected) || !Array.isArray(report.hit_table)) bad();
  const dictionaries = dimensions.map(key => {
    const values = report.cell_dictionaries?.[key];
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) bad();
    return values;
  });
  const matchesIndex = (dimension, value) => dictionaries[dimension].indexOf(value);
  const wantedBook = matchesIndex(1, args.book), wantedMethod = matchesIndex(4, args.method);
  const wantedProp = args.prop ? matchesIndex(2, args.prop) : null;
  if (wantedBook < 0 || wantedMethod < 0 || wantedProp === -1) return;
  for (const rows of [report.cells, report.best_cells || []]) for (const row of rows) {
    if (!Array.isArray(row) || row.length < hitStart || row.length > expected.length) bad();
    if (row[1] !== wantedBook || row[4] !== wantedMethod || wantedProp !== null && row[2] !== wantedProp) continue;
    const cell = {};
    for (let i = 0; i < dimensions.length; i++) {
      if (i === 6 && row[i] === null) continue;
      if (!Number.isSafeInteger(row[i]) || row[i] < 0 || row[i] >= dictionaries[i].length) bad();
      cell[dimensions[i]] = dictionaries[i][row[i]];
    }
    if (cell.date < start || cell.date > end) continue;
    for (let i = 0; i < numericFields.length; i++) cell[numericFields[i]] = row[dimensions.length + i];
    yield validate(cell);
  }
}

export async function rankDevigResults(payload, args, { readPart, signal } = {}) {
  if (!HISTORY_SPORTS.includes(args.sport)) bad();
  const chunked = payload.version === 3;
  if (chunked && (payload.report_encoding !== 'chunked-indexed-v1' || payload.sport !== args.sport || !Array.isArray(payload.parts) || payload.parts.length > 256)) bad();
  const base = validateHeader(chunked ? payload.report : payload, args.sport);
  const report = args.price_source === (base.price_source || 'archive') ? base : args.price_source === 'opening' ? base.opening_report : null;
  if (!report) return { available: false, reason: 'The requested price source has not been published.' };
  validateHeader(report, args.sport);
  if ((report.price_source || 'archive') !== args.price_source) bad();
  if (args.staking === 'quarter-kelly' && report.kelly_version !== 1) return { available: false, reason: 'Quarter-Kelly stakes are unavailable for this report.' };
  if (!report.methods.some(method => method.id === args.method)) return { available: false, reason: 'This devig method has not been published.' };
  if (args.start && !date(args.start) || args.end && !date(args.end) || args.start && args.end && args.start > args.end) throw new Error('Invalid date range');
  const start = args.start && args.start > report.window.start ? args.start : report.window.start;
  const end = args.end && args.end < report.window.end ? args.end : report.window.end;
  if (start > end) return { available: false, reason: 'The requested dates do not overlap the published report.',
    window: report.window, snapshot: payload.snapshot, generated_at: report.generated_at };
  const canonical = new Map(), identities = new Map(), ranks = new Map(), duplicateKeys = new Set();
  for (const reference of report.references) {
    const key = referenceKey(reference.id);
    if (key === null || ranks.has(reference.id)) bad();
    if (identities.has(key)) duplicateKeys.add(key); else identities.set(key, reference.id);
    canonical.set(reference.id, identities.get(key)); ranks.set(reference.id, ranks.size);
  }
  const aliasReferences = new Set(report.references.filter(ref => duplicateKeys.has(referenceKey(ref.id))).map(ref => ref.id));
  const groups = new Map(), chosen = new Map();
  const add = (cell, sign = 1) => {
    const reference = canonical.get(cell.reference);
    if (!reference) bad();
    const key = stableKey([cell.prop, reference]);
    if (!groups.has(key)) groups.set(key, { prop: cell.prop, reference, method: args.method, book: args.book,
      ...Object.fromEntries([...metrics, ...kelly].map(field => [field, 0])) });
    const group = groups.get(key);
    for (const field of metrics) group[field] += sign * cell[field];
    if (report.kelly_version === 1) for (const field of kelly) group[field] += sign * cell[field];
  };
  const consume = part => {
    for (const cell of matchingCells(part, args, start, end)) {
      if (aliasReferences.has(cell.reference)) {
        const key = stableKey(dimensions.map(field => field === 'reference' ? canonical.get(cell.reference) : cell[field]));
        const old = chosen.get(key);
        if (old && ranks.get(old.reference) <= ranks.get(cell.reference)) continue;
        if (old) add(old, -1);
        chosen.set(key, cell);
      }
      add(cell);
    }
  };
  if (!chunked) consume(report);
  else {
    if (report.cells.length || report.best_cells?.length) bad();
    const seen = new Set(); let bytes = 0;
    for (const descriptor of payload.parts) {
      if (!['archive', 'opening'].includes(descriptor.source) || !/^[a-f0-9]{64}$/.test(descriptor.digest)
        || descriptor.dataset !== `devig_results_${args.sport}_part_${descriptor.digest}` || seen.has(descriptor.dataset)
        || !['cells', 'best_cells', 'raw_bytes', 'gzip_bytes'].every(key => Number.isSafeInteger(descriptor[key]) && descriptor[key] >= 0)
        || descriptor.raw_bytes === 0 || descriptor.gzip_bytes === 0
        || descriptor.raw_bytes > 128 * 1024 * 1024 || descriptor.gzip_bytes > 16 * 1024 * 1024) bad();
      seen.add(descriptor.dataset);
      if (descriptor.source !== args.price_source || (args.book === 'best' ? descriptor.best_cells === 0 : descriptor.cells === 0)) continue;
      bytes += descriptor.raw_bytes;
      if (bytes > 512 * 1024 * 1024) throw new Error('Historical query exceeds size limit');
      signal?.throwIfAborted();
      // Read only the selected price source, one part at a time; do not assemble a second full report.
      const part = await readPart(descriptor);
      validateHeader(part, args.sport);
      if (part.version !== 2 || part.opening_report !== undefined || metadata(part) !== metadata(report)
        || part.cells.length !== descriptor.cells || (part.best_cells || []).length !== descriptor.best_cells) bad();
      consume(part);
    }
  }
  const rows = [...groups.values()].map(group => {
    const settled = group.wins + group.losses + group.pushes;
    const stake = args.staking === 'quarter-kelly' ? group.kelly_stake_units : settled;
    const profit = args.staking === 'quarter-kelly' ? group.kelly_profit_units : group.profit_units;
    return { prop: group.prop, reference: group.reference, method: group.method, book: group.book,
      selected: group.selected, wins: group.wins, losses: group.losses, pushes: group.pushes,
      pending: group.pending, ungraded: group.ungraded, settled_bets: settled,
      stake_units: round(stake), profit_units: round(profit), roi_percent: stake > 0 ? round(100 * profit / stake) : null };
  }).filter(row => row.settled_bets >= Math.max(1, args.minimum_bets) && row.roi_percent !== null);
  const metric = args.metric === 'roi' ? 'roi_percent' : 'profit_units';
  rows.sort((a, b) => b[metric] - a[metric] || b.settled_bets - a.settled_bets || stableKey(a).localeCompare(stableKey(b)));
  return { available: true, snapshot: payload.snapshot, generated_at: report.generated_at, filters: args,
    window: { start, end }, total_matches: rows.length, rows: rows.slice(0, args.limit),
    assumptions: report.config,
    interpretation: 'Published Devig Results, not current odds. Each row is one market, reference, method and betting-book strategy. Opening and archived prices are separate. ROI uses settled stakes, including pushes; pending and ungraded offers are excluded. Quarter Kelly uses recorded stakes. Results are not pooled across strategies.' };
}
