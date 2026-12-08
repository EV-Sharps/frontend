import { z } from 'zod';
import { MOVEMENT_SPORTS } from './assistant-datasets.mjs';
import { BETTING_BOOK_NAMES } from './assistant-odds.mjs';

export function registerMarketTools(tool, source, services, access) {
  const selectionPage=args => args.scope === 'main' ? `main?sport=${args.sport}` :
    ({'nhl:atgs':'atgs','nfl:attd':'tds','mlb:hr':'dingers','mlb:k':'strikeouts'}[`${args.sport}:${args.market}`] || args.sport);
  const sport=z.enum(MOVEMENT_SPORTS), text=z.string().trim().min(1).max(160),
    market=z.string().regex(/^[a-z0-9_+]{1,40}$/), line=z.number().finite().min(-10000).max(10000),
    books=z.array(z.enum(BETTING_BOOK_NAMES.filter(book => book !== 'best'))).max(24).optional(),
    scope=z.enum(['main','player_props']).default('main'),
    starts=z.string().datetime({offset:true}), id=z.string().regex(/^[a-f0-9]{24}$/);
  const register=(name,description,schema,method,page) => tool(name,description,schema.strict(),async args => {
    const report=await services[method](args,access);
    return {...report,source:source('EV Sharps '+name.replaceAll('_',' '),page(args),report.as_of || report.generated_at)};
  },{maxTextBytes:48000});
  register('search_main_markets','Search current game moneylines, spreads, totals and period/team totals. Returns exact selection ids, event starts, away-handicap lines, best fresh price per side and quote timestamps. Includes alternate lines. Moneyline line=0.5 is the feed/depth key. Soccer/Cup moneylines include away/draw/home. Use compare_book_prices for all books on one selection.',z.object({
    sport,game:text.optional(),market:market.optional(),line:line.optional(),books,
    offset:z.number().int().min(0).max(100000).default(0),limit:z.number().int().min(1).max(20).default(10),
  }),'searchMainMarkets',args => `main?sport=${args.sport}`);
  register('compare_book_prices','Compare sportsbook prices for one exact upcoming main-market or player-prop selection. Supply game, market and side plus line/player when applicable. Spread line is the requested side’s handicap (home is the negative of the away handicap). Use id or starts_at to resolve ambiguity. Reports raw and site fee-adjusted American prices separately; stale/unknown-time and zero-liquidity quotes cannot rank best. Unknown liquidity is explicitly labeled.',z.object({
    sport,scope,game:text,market,side:z.enum(['away','home','draw','over','under']),line:line.optional(),
    player:text.optional(),id:id.optional(),starts_at:starts.optional(),books,
  }),'compareBookPrices',selectionPage);
  register('get_market_depth','Read published Novig/Kalshi/ProphetX order depth for an exact event and line. Requires starts_at from a current selection. Main line uses the AWAY handicap for spreads and 0.5 for moneylines. Supports NBA/NHL/NFL/MLB/WNBA/NCAAF main ml/spread/total/away_total/home_total; NBA pts/reb/ast/3ptm/dd; NHL ATGS, NFL ATTD, MLB HR. Default takeable mode converts opposite-outcome resting orders into prices and stakes available to take before fees. Resting mode reports pending bids, not trades. Stale/expired entries are excluded; truncated depth is labeled.',z.object({
    sport,scope,game:text,market,line,player:text.optional(),starts_at:starts,
    books:z.array(z.enum(['nv','kal','px'])).max(3).optional(),mode:z.enum(['takeable','resting']).default('takeable'),
    limit:z.number().int().min(1).max(20).default(10),
  }),'getMarketDepth',selectionPage);
  register('search_arbs_and_middles','Search the site’s existing player-prop arbitrage and middle engine with its fees, stake rounding and settlement rules. Main markets are not supported. Choose one sport; amount is total cash budget in USD. min_profit is minimum WORST-CASE return percent, not middle-hit return; default 0 for arbs, -10 for middles/all. A middle can lose outside its range. Default verified requires reported exchange liquidity. Returns timestamped legs, allocations, outcomes, coverage and exclusions; no fills are guaranteed.',z.object({
    sport:z.enum(['nba','nhl','nfl','mlb','wnba','ncaaf']),type:z.enum(['arb','middle','all']).default('arb'),
    prop:market.default('all'),books:z.array(z.enum(BETTING_BOOK_NAMES.filter(book => !['best','poly','polymarket'].includes(book)))).max(24).optional(),
    amount:z.number().min(1).max(100000).default(100),
    min_profit:z.number().min(-100).max(100000).optional(),liquidity:z.enum(['verified','any']).default('verified'),
    limit:z.number().int().min(1).max(8).default(5),
  }),'searchArbsAndMiddles',args => `arb?sport=${args.sport}`);
  register('get_data_status','Inspect publication versions, publication ages, book quote timestamps and dataset coverage for one sport. Separates unavailable from empty datasets. Depth and movement publication metadata does not prove entry freshness. Configured refresh interval is a schedule, not a scraper health signal or a promised next update.',z.object({
    sport,category:z.enum(['all','main','props','movement','depth']).default('all'),
  }),'getDataStatus',args => `main?sport=${args.sport}`);
}
