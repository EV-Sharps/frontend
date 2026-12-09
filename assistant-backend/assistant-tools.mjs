import { rowDueFields } from './assistant-due.mjs';
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { marketCode, oddsDataset, feedClock, gameTiming, searchPositiveEV, bettingBookCode, BETTING_BOOK_NAMES,
  normalizeEVArgs, referenceSpec, referenceUpdates, availableReferenceBooks, DevigInputError, quoteTiming } from './assistant-odds.mjs';
import { ODDS_SPORTS, HISTORY_SPORTS, MOVEMENT_SPORTS, MOVEMENT_WINDOWS, DATASETS, oddsDatasets } from './assistant-datasets.mjs';
import { selectOddsRows } from './assistant-cache.mjs';
import { registerMarketTools } from './assistant-market-tools.mjs';

const number = value => value == null || typeof value === 'boolean' || String(value).trim() === ''
  ? null : Number.isFinite(Number(value)) ? Number(value) : null;
const periods = ['szn', 'L5', 'L10', 'L20', 'lyr', 'career', 'bvt'];
const methods = ['worst', 'probit', 'mult', 'add', 'power'];
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function hitRate(row, period, sport) {
  const rate = row.hitRates?.[period];
  const valid = n => n !== null && n >= 0 && n <= 100;
  if (rate != null) {
    const total = number(rate.t), wins = number(rate.w);
    if (total !== null && total <= 0) return null;
    const percent = number(typeof rate === 'object' ? rate.p : rate);
    if (valid(percent)) return percent;
    if (total > 0 && wins !== null && wins >= 0 && wins <= total) return wins / total * 100;
  }
  if (sport === 'nba' && period === 'career') return null;
  const field = { szn: 'hitRate', lyr: 'hitRateLYR', career: 'hitRateCareer' }[period];
  const percent = field ? number(row[field]) : null;
  return valid(percent) ? period === 'career' && row.under ? 100 - percent : percent : null;
}

export function rankPresets(records, options) {
  const { method, book, prop, window, staking, metric, minimum_bets, limit } = options;
  const result = [];
  for (const [bettingBook, presets] of Object.entries(records[method] || {})) {
    if (bettingBook !== book) continue;
    for (const [key, windows] of Object.entries(presets)) {
      const [market, blend] = key.split('-vs-');
      if (!blend || (prop && market !== prop)) continue;
      const [references, weights] = blend.split(';');
      if (weights) {
        const list = weights.split('+').map(number);
        if (list.length !== references.split('+').length || list.some(n => n === null || n <= 0 || n !== list[0])) continue;
      }
      const stats = windows[window];
      if (!stats) continue;
      const wins = number(stats.wins ?? stats.w), losses = number(stats.losses ?? stats.l), pushes = number(stats.pushes ?? 0);
      if (wins === null || losses === null || wins < 0 || losses < 0) continue;
      const kelly = staking === 'quarter-kelly';
      const settled = wins + losses + (kelly ? pushes ?? 0 : 0);
      if (kelly && (pushes === null || pushes < 0) || settled <= 0 || settled < minimum_bets) continue;
      const profit = number(kelly ? stats.kelly : stats.profit), stake = number(stats.kelly_stake_units);
      const roi = kelly ? profit !== null && stake > 0 ? profit / stake * 100 : null : number(stats.roi);
      const value = metric === 'profit' ? profit : roi;
      if (value === null) continue;
      result.push({ prop: market, book: bettingBook, references: references.split('+'), wins, losses,
        pushes, roi_percent: roi, profit_units: profit, settled_bets: settled, rank_value: value });
    }
  }
  result.sort((a, b) => b.rank_value - a.rank_value || b.settled_bets - a.settled_bets);
  return { total_matches: result.length, rows: result.slice(0, limit) };
}

export function createAssistantMcpServer({ readOdds, readPresets, queryPositiveEV, queryRecommendations, queryDevigResults, queryMovement,
  queryMarketHistory, queryPriceHistory, marketServices,
  tier, site = 'https://evsharps.com', signal, now = Date.now, remote = false }) {
  const server = new McpServer({ name: 'evsharps-research', version: '0.1.0' }, remote ? {
    instructions: 'Use the tools for EV Sharps data. Cite returned source URLs and timestamps. '
      + 'Distinguish current odds from historical performance. Never invent missing prices, results or probabilities. '
      + 'Historical returns do not predict future results. Tools only read data and cannot place bets or change accounts.',
  } : undefined);
  const feeds = new Map();
  const loadFeed = async (sport, prop) => {
    const dataset = oddsDataset(sport, prop);
    if (!feeds.has(dataset)) feeds.set(dataset, readOdds({ sport, prop, tier, signal }));
    const feed = await feeds.get(dataset);
    if (!Array.isArray(feed?.data)) throw new Error('Invalid odds feed');
    return feed;
  };
  const sources = new Map();
  const source = (label, path, updated) => {
    const url = new URL(path, site);
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.pathname += '.html';
    const item = { label, url: url.href, updated: updated ?? null };
    sources.set(item.url, item);
    return item;
  };
  function tool(name, description, schema, run, { multimodal = false, maxTextBytes = 20000 } = {}) {
    server.registerTool(name, { description, inputSchema: schema, annotations: readOnly,
      ...(remote ? { title: name.split('_').map(word => word[0].toUpperCase() + word.slice(1)).join(' '),
        _meta: { securitySchemes: [{ type: 'oauth2', scopes: [] }] } } : {}) }, async args => {
      try {
        signal?.throwIfAborted();
        const result = await run(args);
        const data = multimodal ? result.data : result;
        const text = JSON.stringify(data);
        if (Buffer.byteLength(text) > maxTextBytes) throw new Error('Tool result is too large');
        return { content: [{ type: 'text', text }, ...(multimodal ? result.content : [])], structuredContent: data };
      } catch (error) {
        if (error instanceof DevigInputError) return { isError: true, content: [{ type: 'text', text: error.message }] };
        return { isError: true, content: [{ type: 'text', text: 'This dataset is temporarily unavailable. Do not invent results; ask the user to try again.' }] };
      }
    });
  }
  tool('search_props', 'Search player props, recorded hit rates and published Due/z-scores for the supported sports. due_z_score is the median-based gap score; due_gap_unit and due_z_score_source identify its meaning. Missing scores stay null. Separate feeds: NHL goals=atgs, NFL touchdowns=attd, MLB home runs=hr and strikeouts=k. NFL yards: pass_yd/rush_yd/rec_yd; receptions=rec. Soccer shots=shots, shots on target=sot; NHL shots=sog. Discover other codes with get_available_markets. Empty or seasonal feeds may have no current data. For +EV use search_positive_ev. Game dates use America/New_York; use game_status and starts_at.', z.object({
    sport: z.enum(ODDS_SPORTS), player: z.string().max(80).optional(), prop: z.string().max(40).optional(),
    side: z.enum(['over', 'under', 'either']).default('either'),
    hit_rate_period: z.enum(periods).default('L10'), minimum_hit_rate: z.number().min(0).max(100).optional(),
    limit: z.number().int().min(1).max(15).default(8),
  }), async args => {
    args.prop = marketCode(args.prop, args.sport);
    const feed = await loadFeed(args.sport, args.prop), asOf = now();
    const matches = selectOddsRows(feed, args).filter(row => row.player && !row.blurred && (args.side === 'either' || !!row.under === (args.side === 'under')))
      .map(row => ({ row, rate: hitRate(row, args.hit_rate_period, args.sport) }))
      .filter(({ rate }) => args.minimum_hit_rate == null || rate !== null && rate >= args.minimum_hit_rate);
    matches.sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
    return { source: source(DATASETS[oddsDataset(args.sport, args.prop)].label, DATASETS[oddsDataset(args.sport, args.prop)].page, feed.updated),
      ...feedClock(asOf),
      snapshot: feed.snapshot,
      filters: args, sorted_by: `${args.hit_rate_period} hit rate descending`, total_matches: matches.length,
      rows: matches.slice(0, args.limit).map(({ row, rate }) => ({
        player: row.player, game: row.game, ...gameTiming(feed, row, asOf), team: row.team, market: row.prop,
        line: row.handicap, side: row.under ? 'under' : 'over', hit_rate_percent: rate,
        hit_rate_sample: row.hitRates?.[args.hit_rate_period]?.t ?? null, ...rowDueFields(row),
      })) };
  });
  tool('get_available_markets', 'List available player-prop market codes, build versions and devig methods for one supported sport, including separate scorer/strikeout feeds. Empty feeds mean no published player props, not an unsupported sport. Team markets are excluded from prop EV. Historical results are available only for NBA/NHL/NFL.', z.object({ sport: z.enum(ODDS_SPORTS) }), async ({ sport }) => {
    const datasets = oddsDatasets(sport);
    const reports = await Promise.allSettled(datasets.map(dataset => loadFeed(sport, DATASETS[dataset].market)));
    const loaded = reports.flatMap((report, i) => report.status === 'fulfilled' ? [{ feed: report.value, dataset: datasets[i] }] : []);
    if (!loaded.length) throw new Error('No available feeds');
    return { sport, markets: [...new Set(loaded.flatMap(({ feed }) => feed.data.filter(row => row.player).map(row => row.prop)))].filter(Boolean).sort(),
      sources: loaded.map(({ feed, dataset }) => source(DATASETS[dataset].label, DATASETS[dataset].page, feed.updated)),
      builds: loaded.map(({ feed, dataset }) => ({ dataset, ...feed.snapshot, rows: feed.data.length })),
      unavailable_datasets: datasets.filter((_, i) => reports[i].status === 'rejected'),
      ...feedClock(now()),
      preset_methods: methods, reference_books: availableReferenceBooks({ data: loaded.flatMap(({ feed }) => feed.data) }),
      reference_books_by_market: Object.fromEntries([...new Set(loaded.flatMap(({ feed }) => feed.data.filter(row => row.player).map(row => row.prop)))].filter(Boolean)
        .map(prop => [prop, Object.keys(availableReferenceBooks({ data: loaded.flatMap(({ feed }) => feed.data) }, prop))])),
      devig_inputs: { blends: true, custom_weights: true, one_sided: ['site', 'exclude'], reference_policy: ['available', 'all'] },
      note: 'Some sports or price sources have no records for particular methods.' };
  });
  tool('search_positive_ev', 'Calculate player-prop EV against ANY reference code present in bookOdds, including ESPN/theScore (espn), sportsbooks and prediction markets. reference_book accepts a single code or a + separated blend, e.g. circa+pn+espn; optional reference_weights are positional, default equal. Saved syntax circa+pn+espn;2+2+1 is also accepted. Discover actual codes with get_available_markets. Devig each book then weight fair probabilities; worst is minimum power/multiplicative/additive per book. one_sided=site follows website estimates and labels assumptions; exclude requires paired quotes. reference_policy=available renormalizes usable references and reports omissions; all requires every positive-weight reference. Scorers atgs/attd/hr default over, other props either. Betting offers include site fees. Only upcoming half-point player props and quotes under 10 minutes qualify. Missing data does not make a book unsupported. Use next_offset to retrieve more matches. Return tool EV, not a manually reconstructed blend. Rows include published Due/z-score statistics as historical context; these do not change EV.', z.object({
    sport: z.enum(ODDS_SPORTS), prop: z.string().min(1).max(40),
    reference_book: z.string().trim().min(1).max(800).describe('Any bookOdds code or + separated blend, e.g. espn or circa+pn+espn. Full-name aliases and saved book+book;weight+weight syntax accepted.'),
    reference_weights: z.array(z.number().min(0).max(1000000)).min(1).max(24).optional().describe('Weights in reference-book order; omitted means equal. Zero disables that reference. Do not combine with inline weights.'),
    one_sided: z.enum(['site', 'exclude']).default('site').describe('site matches website one-sided estimates, explicitly labeled; exclude requires paired prices.'),
    reference_policy: z.enum(['available', 'all']).default('available').describe('available reweights usable references and reports omissions; all requires every positive-weight reference.'),
    betting_book: z.enum(BETTING_BOOK_NAMES).default('best').describe('Betting sportsbook: dk = DraftKings, fd = FanDuel. Full-name aliases are normalized to feed codes.'),
    player: z.string().max(80).optional(), side: z.enum(['over', 'under', 'either']).optional(),
    method: z.enum(methods).default('worst'), minimum_ev: z.number().min(0).max(100).default(0),
    limit: z.number().int().min(1).max(15).default(8),
    offset: z.number().int().min(0).max(100000).default(0),
  }), async args => {
    args.prop = marketCode(args.prop, args.sport);
    args.side ||= ['atgs', 'attd', 'hr'].includes(args.prop) ? 'over' : 'either';
    args = normalizeEVArgs(args);
    const spec = referenceSpec(args);
    let report, updates;
    if (queryPositiveEV) {
      report = await queryPositiveEV(args);
      ({ source_updates: updates, ...report } = report);
    } else {
      const feed = await loadFeed(args.sport, args.prop);
      report = searchPositiveEV(feed, args, now());
      updates = referenceUpdates(feed, args);
      for (const row of report.rows) updates[row.betting_book] = row.updated_at;
    }
    const params = new URLSearchParams({ prop: args.prop, devig: args.reference_book, method: args.method });
    if (spec.books.length > 1) params.set('weight', spec.weights.map(weight => weight.toLocaleString('en-US', { useGrouping: false, maximumSignificantDigits: 21 })).join('-'));
    if (args.reference_policy === 'all') params.set('required', spec.books.filter((_, i) => spec.weights[i] > 0).join(','));
    if (args.betting_book !== 'best') params.set('book', args.betting_book);
    if (args.side !== 'either') params.set('ou', args.side === 'under' ? 'u' : 'o');
    return { ...report, source: source(`${args.sport.toUpperCase()} ${args.prop.toUpperCase()} vs ${spec.label}`,
      `${DATASETS[oddsDataset(args.sport, args.prop)].page}?${params}`, updates) };
  });
  if (queryMovement) tool('search_biggest_moves', 'Rank the biggest moves from the Movement page for one sport. Uses absolute fair-probability change in percentage points, not EV or American-odds differences. Defaults: last 6h, sportsbook consensus, side 0 (first market side, usually over/yes), either direction. Supports 1h/3h/6h/12h/today, named sportsbook references (pn=Pinnacle), markets, players/teams and games. Consensus uses matched paired sportsbook quotes and multiplicative devig. Captures are periodic, usually 30 minutes apart; started games and captures older than 60 minutes are excluded. This is captured price movement, not live offered prices or proof of sharp money. Use the current EV tool separately when asked whether a move is still +EV.', z.object({
    sport: z.enum(MOVEMENT_SPORTS), window: z.enum(MOVEMENT_WINDOWS).default('6h'),
    reference: z.string().regex(/^[a-z0-9][a-z0-9_]*$/).max(40).default('consensus'),
    direction: z.enum(['all', 'shortening', 'drifting']).default('all'),
    side: z.number().int().min(0).max(2).default(0), prop: z.string().max(60).optional(),
    search: z.string().max(200).optional(), game: z.string().max(250).optional(),
    limit: z.number().int().min(1).max(10).default(5),
  }), async args => {
    args.prop = marketCode(args.prop, args.sport);
    const report = await queryMovement(args);
    const params = new URLSearchParams({ sport: args.sport, window: args.window, reference: args.reference,
      side: String(args.side), direction: args.direction });
    if (args.prop) params.set('props', args.prop);
    if (args.search) params.set('query', args.search);
    if (args.game) params.set('games', args.game);
    return { ...report, source: source(`${args.sport.toUpperCase()} biggest moves`, `movement?${params}`, report.updated_at) };
  });
  tool('get_prop_details', 'Get additional book quotes, historical hit-rate samples and published Due/z-score gap statistics for one player/market. due.g uses games since a goal; homerLogs.pa uses plate appearances since a home run, with BBE context when present. Scores are historical descriptions, not win probabilities. Use only when details beyond the compact search results are needed. All book price pairs are over/under; quoted prices are raw, before exchange fees. Narrow with game and line when a player has multiple selections.', z.object({
    sport: z.enum(ODDS_SPORTS), prop: z.string().min(1).max(40), player: z.string().min(1).max(80),
    game: z.string().max(80).optional(), line: z.number().finite().optional(),
    side: z.enum(['over', 'under', 'either']).default('either'),
  }), async args => {
    args.prop = marketCode(args.prop, args.sport);
    const feed = await loadFeed(args.sport, args.prop), at = now();
    const rows = selectOddsRows(feed, args).filter(row => row.player && !row.blurred && (args.side === 'either' || !!row.under === (args.side === 'under')));
    return { ...feedClock(at), snapshot: feed.snapshot, filters: args, total_matches: rows.length,
      rows: rows.slice(0, 3).map(row => ({ player: row.player, game: row.game, market: row.prop, line: row.handicap,
        side: row.under ? 'under' : 'over', ...gameTiming(feed, row, at), ...rowDueFields(row),
        prices_over_under: Object.fromEntries(Object.entries(row.bookOdds || {}).filter(([book]) => book !== 'circa' || !row.circa_blurred).slice(0, 24)),
        quote_timing: Object.fromEntries(Object.keys(row.bookOdds || {}).filter(book => book !== 'circa' || !row.circa_blurred)
          .slice(0, 24).map(book => [book, quoteTiming(feed, book, at)])),
        hit_rates: Object.fromEntries(periods.map(period => [period, { percent: hitRate(row, period, args.sport), sample: row.hitRates?.[period]?.t ?? null }])) })),
      source: source(`${args.sport.toUpperCase()} ${args.prop.toUpperCase()}`, DATASETS[oddsDataset(args.sport, args.prop)].page, feed.updated) };
  });
  if (queryRecommendations) tool('search_recommendations', 'Search the published Recommendations EV build across its sports. Returns its screened subset, with quote freshness and start-time buffer rechecked now. Sorts by floor EV then EV. An empty recommendation list does not mean there are no +EV offers; use search_positive_ev for your chosen reference book or blend. Multiple books on the same play are alternatives.', z.object({
    sport: z.enum(MOVEMENT_SPORTS).optional(), book: z.string().regex(/^[a-z0-9_]+$/).max(20).optional(),
    prop: z.string().max(40).optional(), player: z.string().max(80).optional(),
    minimum_ev: z.number().min(0).max(100).default(0), limit: z.number().int().min(1).max(10).default(5),
  }), async args => {
    if (args.prop) args.prop = marketCode(args.prop, args.sport);
    const report = await queryRecommendations(args);
    return { ...report, source: source('Published recommendations', DATASETS.recommendations.page, report.generated_at) };
  });
  if (queryDevigResults) tool('rank_devig_results', 'Rank the published Devig Results build by profit or ROI for an explicit betting-book strategy, method, market and date range. Supports archived or opening prices and flat or quarter-Kelly stakes. Each result is a separate market/reference strategy, never pool their returns. This is the Devig Results page, not the older cheat-sheet preset windows.', z.object({
    sport: z.enum(HISTORY_SPORTS), book: z.string().regex(/^[a-z0-9_]+$/).max(20).default('best'),
    prop: z.string().max(40).optional(), method: z.enum(methods).default('probit'),
    start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    price_source: z.enum(['archive', 'opening']).default('archive'), staking: z.enum(['flat', 'quarter-kelly']).default('flat'),
    metric: z.enum(['profit', 'roi']).default('profit'), minimum_bets: z.number().int().min(1).max(100000).default(20),
    limit: z.number().int().min(1).max(10).default(5),
  }), async args => {
    const report = await queryDevigResults(args);
    return { ...report, source: source(`${args.sport.toUpperCase()} ${args.price_source} devig results`,
      DATASETS[`devig_results_${args.sport}`].page, report.generated_at) };
  });
  tool('rank_devig_presets', 'Compare historical equal-weight devig presets by recorded ROI or total profit in units. Distinguish historical returns from future expectations. Kelly ROI requires actual settled stakes; missing data must stay missing. Use an explicit betting book; best means the recorded best-price strategy.', z.object({
    sport: z.enum(['nba', 'nhl', 'nfl']), method: z.enum(methods).default('probit'),
    book: z.string().regex(/^[a-z0-9_]+$/).max(20).default('best'), prop: z.string().max(40).optional(),
    window: z.enum(['All', 'SZN', 'L3', 'L7', 'L14', 'L30', 'L60']).default('All'),
    price_source: z.enum(['closing', 'opening']).default('closing'),
    staking: z.enum(['flat', 'quarter-kelly']).default('flat'), metric: z.enum(['roi', 'profit']).default('profit'),
    minimum_bets: z.number().int().min(0).max(100000).default(20), limit: z.number().int().min(1).max(15).default(8),
  }), async args => {
    const report = await readPresets({ sport: args.sport, priceSource: args.price_source, signal });
    const origin = source(`${args.sport.toUpperCase()} ${args.price_source} preset records`, `cheat?sport=${args.sport}&method=${args.method}`, report.updated);
    if (!report.available || args.staking === 'quarter-kelly' && report.kellyAvailable === false) {
      return { source: origin, available: false, reason: 'No records available for this price source or staking mode.' };
    }
    if (!Object.hasOwn(report.records, args.method)) return { source: origin, available: false,
      reason: 'This method has no published records.', available_methods: Object.keys(report.records) };
    return { source: origin, available: true, filters: args, ...rankPresets(report.records, args),
      interpretation: 'Historical results only. Flat staking risks 1u per bet. Quarter Kelly uses a fixed 100u bankroll without compounding. ROI is a percentage; profit is units.' };
  });
  tool('explain_site_terms', 'Explain hit rates, Due/z-scores, devig, ROI, units, and preset price sources using the site definitions.', z.object({}), async () => ({
    hit_rate: 'Percentage of historical games where the selected side cleared this line. This is descriptive history, not a fair win probability. Missing history is not zero.',
    due: 'Published median-based gap z-score: how far the current gap since a goal or home run is above or below the historical median, in standard-deviation units. A positive value means a longer gap; it is not a win probability or evidence that the next outcome is more likely. Missing is not zero. The gap unit is games for due.g and plate appearances for homerLogs.pa; z is the separate mean-based score.',
    devig: 'Removes bookmaker margin to estimate market-implied fair probabilities. Multiplicative normalizes by the sum of implied probabilities; additive subtracts an equal share of excess probability from each outcome.',
    roi: 'Net profit divided by total settled stakes, expressed as a percentage.',
    units: 'A unit is the chosen stake measure. Total units and ROI can rank presets differently.',
    prices: 'Opening and closing presets use different recorded prices. Do not substitute one when the other is missing.',
    source: source('Site guide', 'faq', null),
  }));
  if (queryMarketHistory) tool('search_market_history', 'Find captured price histories for player props OR main game markets: moneylines (ml), spreads, totals, team totals and period markets when recorded. scope=main excludes player props; scope=player_props excludes main markets. Search by player/team/game and optional exact market code. Returns selection ids, side_labels and lines_by_side for get_price_history. NHL atgs includes separate 0.5 (1+ goal) and 1.5 (2+ goals) selections; choose the requested line. Main spread lines are stored from the away perspective; use lines_by_side for the chosen team. Soccer moneylines may have three outcomes including a draw. Histories cover the current Eastern-time day only, with periodic captures; started/stale and one-sided histories remain available. These are not current live prices.', z.object({
    sport: z.enum(MOVEMENT_SPORTS), scope: z.enum(['all', 'main', 'player_props']).default('all'),
    window: z.enum(MOVEMENT_WINDOWS).default('today'), market: z.string().max(60).optional(),
    search: z.string().max(200).optional(), game: z.string().max(250).optional(),
    offset: z.number().int().min(0).max(1000000).default(0), limit: z.number().int().min(1).max(10).default(8),
  }).strict(), async args => {
    const report = await queryMarketHistory(args);
    const params = new URLSearchParams({ sport: args.sport, window: args.window });
    if (args.search) params.set('query', args.search);
    if (args.game) params.set('games', args.game);
    return { ...report, source: source(`${args.sport.toUpperCase()} recorded market histories`, `movement?${params}`, report.updated_at) };
  });
  if (queryPriceHistory) tool('get_price_history', 'Get price changes over time and a PNG chart for one captured selection, including player props and main markets. First use search_market_history to obtain id and side index (never assume a soccer home price is index 1). Returns raw American sportsbook prices, timestamps, missing-price gaps and first/last summaries. Choose up to four book codes (e.g. dk, fd, pn, circa); omitted books selects up to four available books. include_chart=true returns an image of the complete selected window. Structured points are paginated (60 per page); next_offset retrieves the rest, usually with include_chart=false. Default chart labels American odds on a probability-scaled axis; scale=probability labels raw implied percent. Quotes are before fees, not devigged fair values or live offers. Current Eastern-time day only; window-boundary carry and stale/started status are explicitly labeled.', z.object({
    sport: z.enum(MOVEMENT_SPORTS), id: z.string().regex(/^[a-f0-9]{24}$/),
    side: z.number().int().min(0).max(2).describe('Index from the selected history side_labels; required.'),
    window: z.enum(MOVEMENT_WINDOWS).default('today'),
    books: z.array(z.string().regex(/^[a-z0-9][a-z0-9_]{0,39}$/)).max(4).optional(),
    include_chart: z.boolean().default(true), scale: z.enum(['american', 'probability']).default('american'),
    offset: z.number().int().min(0).max(1000000).default(0), limit: z.number().int().min(1).max(60).default(60),
  }).strict(), async args => {
    const { chart_points: chartPoints, ...report } = await queryPriceHistory(args);
    const params = new URLSearchParams({ sport: args.sport, window: args.window, side: String(args.side) });
    if (report.selection?.market) params.set('props', report.selection.market);
    if (report.selection?.player) params.set('query', report.selection.player);
    if (report.selection?.game) params.set('games', report.selection.game);
    const data = { ...report, source: source(`${args.sport.toUpperCase()} captured price history`, `movement?${params}`, report.updated_at),
      chart: { requested: args.include_chart, available: false, scale: args.scale, time_zone: 'America/New_York',
        scope: 'complete selected window', plotted_points: 0 } };
    const content = [];
    if (args.include_chart && chartPoints?.length) {
      try {
        const { renderPriceHistoryChart } = await import('./assistant-price-chart.mjs');
        const image = await renderPriceHistoryChart(data, chartPoints, args.scale, signal);
        if (image) { content.push(image); data.chart.available = true; data.chart.plotted_points = chartPoints.length; }
      } catch {
        signal?.throwIfAborted();
        data.chart.note = 'The chart renderer is temporarily unavailable. Recorded prices are still available in the data.';
      }
    }
    return { data, content };
  }, { multimodal: true, maxTextBytes: 32000 });
  if (marketServices) registerMarketTools(tool, source, marketServices, {tier,signal});
  return { server, sources: () => [...sources.values()] };
}

export async function createAssistantTools(options) {
  const { server, sources } = createAssistantMcpServer(options);
  // Images go directly to the authenticated website response, never into model input.
  // One request makes at most three tool calls; repeated charts replace the same entry.
  const charts = new Map();
  const client = new Client({ name: 'evsharps-website', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  return {
    definitions: tools.map(({ name, description, inputSchema }) => ({ type: 'function', name, description, parameters: inputSchema, strict: false })),
    call: async (name, args) => {
      if (!tools.some(tool => tool.name === name)) return { error: 'Unknown tool' };
      const result = await client.callTool({ name, arguments: args });
      const report = result.structuredContent;
      if (name === 'get_price_history' && !result.isError && report?.chart) {
        report.chart.displayed_on_website = false;
        const image = result.content?.find(item => item.type === 'image' && item.mimeType === 'image/png'
          && typeof item.data === 'string' && item.data.length <= 699052 && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(item.data));
        if (report.chart.available && report.selection && image) {
          const row = report.selection;
          const key = JSON.stringify([report.sport, row.id, row.side_index, report.day, report.window, report.books, report.chart.scale]);
          if (charts.has(key) || charts.size < 3) {
            const title = `${row.player || row.game} / ${row.market} / ${row.side}${row.line == null ? '' : ` ${row.line}`}`.slice(0, 240);
            charts.set(key, { mimeType: 'image/png', data: image.data,
              alt: `${title}. Recorded sportsbook prices over time.`,
              caption: `${title} · ${report.day} · ${report.window} · Eastern time · Raw prices before fees.` });
            report.chart.displayed_on_website = true;
          }
        }
      }
      return result.structuredContent || { result: result.content, isError: !!result.isError };
    },
    sources,
    charts: () => [...charts.values()],
    close: async () => { charts.clear(); await client.close(); await server.close(); },
  };
}
