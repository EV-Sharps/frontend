import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { z } from 'zod';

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

export async function createAssistantTools({ readOdds, readPresets, tier, site = 'https://evsharps.com', signal }) {
  const server = new McpServer({ name: 'evsharps-research', version: '0.1.0' });
  const sources = new Map();
  const source = (label, path, updated) => {
    const url = new URL(path, site);
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.pathname += '.html';
    const item = { label, url: url.href, updated: updated ?? null };
    sources.set(item.url, item);
    return item;
  };
  function tool(name, description, schema, run) {
    server.registerTool(name, { description, inputSchema: schema, annotations: readOnly }, async args => {
      try {
        signal?.throwIfAborted();
        const data = await run(args);
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      } catch (_) {
        return { isError: true, content: [{ type: 'text', text: 'This dataset is temporarily unavailable. Do not invent results; ask the user to try again.' }] };
      }
    });
  }
  tool('search_props', 'Search NBA or NHL props in the latest published feed permitted by this account. Prices and hit rates describe the row side. Returns recorded prices, not newly calculated EV. Report feed dates; never call an old feed live. Use exact market codes from get_available_markets.', z.object({
    sport: z.enum(['nba', 'nhl']), player: z.string().max(80).optional(), prop: z.string().max(40).optional(),
    side: z.enum(['over', 'under', 'either']).default('either'),
    hit_rate_period: z.enum(periods).default('L10'), minimum_hit_rate: z.number().min(0).max(100).optional(),
    limit: z.number().int().min(1).max(15).default(8),
  }), async args => {
    const feed = await readOdds({ sport: args.sport, tier, signal });
    if (!Array.isArray(feed?.data)) throw new Error('Invalid odds feed');
    const matches = feed.data.filter(row => (!args.player || String(row.player || '').toLowerCase().includes(args.player.toLowerCase()))
      && (!args.prop || row.prop === args.prop)
      && (args.side === 'either' || !!row.under === (args.side === 'under')))
      .map(row => ({ row, rate: hitRate(row, args.hit_rate_period, args.sport) }))
      .filter(({ rate }) => args.minimum_hit_rate == null || rate !== null && rate >= args.minimum_hit_rate);
    matches.sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
    return { source: source(`${args.sport.toUpperCase()} props`, args.sport, feed.updated),
      filters: args, sorted_by: `${args.hit_rate_period} hit rate descending`, total_matches: matches.length,
      rows: matches.slice(0, args.limit).map(({ row, rate }) => ({
        player: row.player, game: row.game, date: row.dt, team: row.team, market: row.prop,
        line: row.handicap, side: row.under ? 'under' : 'over', hit_rate_percent: rate,
        hit_rate_sample: row.hitRates?.[args.hit_rate_period]?.t ?? null,
        book_prices_over_under: Object.fromEntries(Object.entries(row.bookOdds || {}).slice(0, 24)),
      })) };
  });
  tool('get_available_markets', 'List supported NBA/NHL market codes and preset methods. Start here if the user requests an unfamiliar market. This first version searches odds for NBA/NHL and historical presets for NBA/NHL/NFL.', z.object({ sport: z.enum(['nba', 'nhl']) }), async ({ sport }) => {
    const feed = await readOdds({ sport, tier, signal });
    if (!Array.isArray(feed?.data)) throw new Error('Invalid feed');
    return { sport, markets: [...new Set(feed.data.map(row => row.prop))].filter(Boolean).sort(),
      source: source(`${sport.toUpperCase()} props`, sport, feed.updated),
      preset_methods: methods, note: 'Some sports or price sources have no records for particular methods.' };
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
  tool('explain_site_terms', 'Explain hit rates, devig, ROI, units, and preset price sources using the site definitions.', z.object({}), async () => ({
    hit_rate: 'Percentage of historical games where the selected side cleared this line. This is descriptive history, not a fair win probability. Missing history is not zero.',
    devig: 'Removes bookmaker margin to estimate market-implied fair probabilities. Multiplicative normalizes by the sum of implied probabilities; additive subtracts an equal share of excess probability from each outcome.',
    roi: 'Net profit divided by total settled stakes, expressed as a percentage.',
    units: 'A unit is the chosen stake measure. Total units and ROI can rank presets differently.',
    prices: 'Opening and closing presets use different recorded prices. Do not substitute one when the other is missing.',
    source: source('Site guide', 'faq', null),
  }));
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
      return result.structuredContent || { result: result.content, isError: !!result.isError };
    },
    sources: () => [...sources.values()],
    close: async () => { await client.close(); await server.close(); },
  };
}
