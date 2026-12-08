import { feedClock } from './assistant-odds.mjs';
import { marketCode } from './assistant-datasets.mjs';

const scopeOf = row => row.player ? 'player_props' : 'main';
const round = value => Math.round(value * 10000) / 10000;
const priceNote = 'Periodic captured American odds before fees, not live offers or official opening prices. '
  + 'Each series keeps one event, market and line. Quotes carry forward between deltas until withdrawn; null prices are gaps. '
  + 'A carried window-start point retains its original observation time. History resets each Eastern-time day.';

function selectionInfo(row) {
  const stored = row.handicap !== '' && row.handicap != null && Number.isFinite(Number(row.handicap)) ? Number(row.handicap) : null;
  const spread = scopeOf(row) === 'main' && /(?:^|_)spread$/.test(row.prop) && row.side_labels.length === 2;
  return { id: row.id, event_id: row.event_id, game: row.game, player: row.player || null,
    market: row.prop, scope: scopeOf(row), starts_at: row.start, side_labels: row.side_labels,
    // The feed stores spreads from the away side. Home prices keep index 1.
    lines_by_side: row.side_labels.map((_, side) => spread && side === 1 && stored !== null ? -stored : stored),
    stored_line: row.handicap, line_basis: spread ? 'away-team spread' : 'market threshold',
    first_capture_at: row.observed_first_at || row.first_at, latest_capture_at: row.last_at,
    capture_status: ['started', 'stale'].includes(row.status) ? row.status : 'recorded',
    note: ['started', 'stale'].includes(row.status) ? row.note : null };
}

export function historySearchOptions(engine, args) {
  const market = new Map([['moneyline', 'ml'], ['totals', 'total'], ['spreads', 'spread']]).get(args.market)
    || marketCode(args.market, args.sport);
  return engine.movementQuery({ sport: args.sport, window: args.window ?? 'today',
    props: market || '', query: args.search || '', ...(args.game ? { games: args.game } : {}),
    offset: String(args.offset ?? 0), limit: String(args.limit ?? 8) });
}

export function searchMarketHistory(engine, data, args, now) {
  const options = historySearchOptions(engine, args);
  const scope = args.scope || 'all';
  if (!['all', 'main', 'player_props'].includes(scope)) throw new Error('Unsupported market scope');
  // Filter before pagination so a large prop slate cannot hide main markets.
  const scoped = scope === 'all' ? data : { ...data,
    series: new Map([...data.series].filter(([, series]) => scopeOf(series.info) === scope)), summaries: new Map() };
  const result = engine.movementResponse(scoped, options, now);
  return { ...feedClock(now), snapshot: data.snapshot, sport: data.sport, day: result.day,
    status: result.status === 'awaiting_today' ? result.status : result.total ? 'ok' : 'empty',
    updated_at: result.updated, window: result.window, window_start: result.window_start,
    window_end: result.window_end, history_truncated: result.history_truncated,
    capture_interval_minutes: result.interval_minutes, total_matches: result.total,
    offset: options.offset, next_offset: options.offset + result.rows.length < result.total ? options.offset + result.rows.length : null,
    rows: result.rows.map(row => ({ ...selectionInfo(row), captured_points: row.point_count })),
    interpretation: priceNote + ' Use an id and the desired side index with get_price_history. Started or stale histories remain searchable.' };
}

export function priceHistory(engine, data, args, now) {
  const options = engine.movementQuery({ sport: args.sport, window: args.window ?? 'today', id: args.id,
    side: String(args.side), limit: '1' });
  if (!options.id) throw new Error('A selection id is required');
  const result = engine.movementResponse(data, options, now);
  const base = { ...feedClock(now), snapshot: data.snapshot, sport: data.sport, day: result.day,
    updated_at: result.updated, window: result.window, window_start: result.window_start,
    window_end: result.window_end, history_truncated: result.history_truncated,
    capture_interval_minutes: result.interval_minutes, interpretation: priceNote };
  if (!result.selection) return { ...base, status: result.status, note: result.note, selection: null,
    available_books: [], books: [], total_points: 0, points: [], chart_points: [], next_offset: null };
  const row = result.selection;
  const available = [...new Set(result.points.flatMap(point => Object.entries(point.prices)
    .filter(([, price]) => engine.americanProbability(price) !== null).map(([book]) => book)))].sort();
  const preferred = ['dk', 'fd', 'pn', 'circa'];
  const requested = [...new Set(args.books || [])];
  if (requested.length > 4 || requested.some(book => !/^[a-z0-9][a-z0-9_]{0,39}$/.test(book))) throw new Error('Choose up to four book codes');
  const books = requested.length ? requested.filter(book => available.includes(book))
    : [...preferred.filter(book => available.includes(book)), ...available.filter(book => !preferred.includes(book))].slice(0, 4);
  const allPoints = books.length ? result.points.map(point => ({ at: point.ts, observed_at: point.observed_at,
    carried: point.carried, prices: Object.fromEntries(books.map(book => [book, point.prices[book] ?? null])) })) : [];
  const offset = args.offset ?? 0, limit = args.limit ?? 60;
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 60) throw new Error('Invalid history page');
  const points = allPoints.slice(offset, offset + limit);
  return { ...base, status: books.length ? 'ok' : 'no_prices', selection: { ...selectionInfo(row),
    side_index: options.side, side: row.side_labels[options.side], line: selectionInfo(row).lines_by_side[options.side] },
    available_books: available, books, unavailable_books: requested.filter(book => !available.includes(book)),
    summaries: Object.fromEntries(books.map(book => {
      const captured = allPoints.filter(point => point.prices[book] !== null), first = captured[0], last = captured.at(-1);
      return [book, { first_price: first.prices[book], first_at: first.at, first_observed_at: first.observed_at,
        last_price: last.prices[book], last_at: last.at, latest_capture_price: allPoints.at(-1).prices[book],
        implied_probability_change_pp: round((engine.americanProbability(last.prices[book]) - engine.americanProbability(first.prices[book])) * 100) }];
    })),
    offset, total_points: allPoints.length, returned_points: points.length,
    next_offset: offset + points.length < allPoints.length ? offset + points.length : null, points,
    // Internal chart input: removed before the MCP structured/text result is serialized.
    chart_points: allPoints,
  };
}
