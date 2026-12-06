import { feedClock } from './assistant-odds.mjs';

const round = value => Math.round(value * 100) / 100;

// Reuse the Movement page's injected engine, including its window/cohort cache.
// Only compact summaries reach the model; quote delta histories stay server-side.
export function movementOptions(engine, args) {
  return engine.movementQuery({ sport: args.sport, window: args.window ?? '6h',
    reference: args.reference ?? 'consensus', direction: args.direction ?? 'all',
    side: String(args.side ?? 0), props: args.prop || '', query: args.search || '',
    ...(args.game ? { games: args.game } : {}), offset: '0', limit: String(args.limit ?? 5) });
}

export function biggestMoves(engine, data, options, now) {
  const result = engine.movementResponse(data, options, now);
  // The engine ranks usable moves before zero/missing values. Filtering those
  // after its bounded top-N selection therefore preserves the biggest moves.
  const rows = result.rows.filter(row => row.status === 'ok' && row.fair_comparable === true
    && Number.isFinite(row.change_pp) && round(row.change_pp) !== 0
    && row.first_fair_at && row.current_fair_at && row.first_fair_at !== row.current_fair_at);
  return { ...feedClock(now), snapshot: data.snapshot, sport: result.sport, day: result.day,
    status: rows.length ? 'ok' : result.status === 'ok' ? 'no_moves' : result.status,
    note: rows.length ? null : result.note || 'No eligible nonzero moves match these filters.',
    updated_at: result.updated, window: result.window, window_start: result.window_start,
    window_end: result.window_end, history_truncated: result.history_truncated,
    capture_interval_minutes: result.interval_minutes, max_capture_age_minutes: result.max_age_minutes,
    reference: options.reference, devig_method: 'mult', direction: options.direction,
    side: options.side, filters: { prop: options.props, search: options.query, games: options.games },
    returned_rows: rows.length,
    rows: rows.map(row => ({ id: row.id, player: row.player || null, game: row.game, market: row.prop,
      line: row.handicap, side: row.side_labels[row.side], side_index: row.side,
      starts_at: row.start, direction: row.change_pp > 0 ? 'shortening' : 'drifting',
      change_percentage_points: round(row.change_pp),
      first_fair_probability_percent: round(row.first_probability * 100),
      current_fair_probability_percent: round(row.current_probability * 100),
      first_fair_odds: row.first_fair, current_fair_odds: row.current_fair,
      reference_books: [...row.reference_books], baseline_at: row.first_fair_at,
      baseline_observed_at: row.baseline_observed_at, baseline_carried: row.first_fair_carried,
      latest_capture_at: row.current_fair_at, capture_age_minutes: round((now - Date.parse(row.last_at)) / 60000) })),
    interpretation: 'Movement page ranking by absolute change in fair probability, measured in percentage points (pp). Positive is shortening; negative is drifting. Fair prices remove margin using multiplicative normalization. Consensus requires at least two matched sportsbooks; a named reference uses that book alone. These are periodic captured observations, not live offered prices, official openers, proof of sharp betting activity, or evidence of positive EV. Started games, stale captures, unmatched fair endpoints and zero moves are excluded.' };
}
