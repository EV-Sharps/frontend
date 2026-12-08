import { createSnapshotReader } from './assistant-cache.mjs';
import { MOVEMENT_SPORTS, ODDS_SPORTS, oddsDatasets, oddsDataset, marketCode, normalizeOddsFeed } from './assistant-datasets.mjs';
import { feedClock, quoteTiming } from './assistant-odds.mjs';
import { clean, compactMarketFeed, marketSelections, selectedBooks, rankedQuotes, selectionInfo, validRawOdds, MAIN_MARKET } from './assistant-market-prices.mjs';
import { readMarketDepth, DEPTH_SPORTS } from './assistant-market-depth.mjs';

function accessCheck(args, access) {
  if (access?.tier !== 'sharp') throw new Error('Sharp subscription required');
  access.signal?.throwIfAborted();
  if (!MOVEMENT_SPORTS.includes(args.sport)) throw new Error('Unsupported sport');
}
function market(value, sport) {
  const result = marketCode(value,sport);
  if (typeof result !== 'string' || !/^[a-z0-9_+]{1,40}$/.test(result)) throw new Error('Invalid market');
  return result;
}
const cap = (value, fallback, maximum) => {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < 1 || result > maximum) throw new Error('Invalid limit');
  return result;
};

export function createMarketDataService({getEV,getSnapshotMetadata,arbitrage,depthEngines,now=Date.now}) {
  const snapshots = createSnapshotReader({getEV,getSnapshotMetadata,maxEntries:16,maxBytes:64*1024*1024});
  const read = (dataset,signal) => snapshots.read({request:{props:dataset,free:false},expected:dataset,kind:'research',signal,
    prepare:compactMarketFeed});
  async function metadata(dataset, signal) {
    const buffer = await getEV({props:dataset,free:false}); signal?.throwIfAborted();
    const info = getSnapshotMetadata(buffer);
    if (info?.dataset !== dataset || !Number.isFinite(Date.parse(info.version))) throw new Error('Unavailable snapshot');
    return {dataset,version:info.version,published_at:info.publishedAt || info.version};
  }
  return {
    async searchMainMarkets(args, access) {
      accessCheck(args,access);
      const limit=cap(args.limit,10,20), offset=args.offset ?? 0, books=selectedBooks(args.books);
      if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new Error('Invalid offset');
      if (args.market && !MAIN_MARKET.test(args.market)) throw new Error('Unsupported main market');
      const feed=await read(`${args.sport}_main`,access.signal), time=now();
      const rows=marketSelections(feed,args.sport,'main',time).filter(row => (!args.game || row.game === clean(args.game)) &&
        (!args.market || row.market === args.market) && (args.line == null || row.line === args.line)).map(row => ({...selectionInfo(row),
          outcomes:row.sides.map(side => { const quotes=rankedQuotes(row,side,books).filter(q => q.eligible);
            return {side,line:/(?:^|_)spread$/.test(row.market) && side === 'home' ? -row.line : row.line,
              best:quotes[0] || null,eligible_books:quotes.length}; })})).filter(row => row.outcomes.some(side => side.best));
      rows.sort((a,b) => a.starts_at.localeCompare(b.starts_at) || a.game.localeCompare(b.game) || a.market.localeCompare(b.market) || a.line-b.line);
      return {...feedClock(time),snapshot:feed.snapshot,total_matches:rows.length,rows:rows.slice(offset,offset+limit),
        next_offset:offset+limit < rows.length ? offset+limit : null,
        note:'Upcoming games with known starts and fresh quotes only. Spread line is the away handicap; home handicap is its negative. Moneyline depth key is 0.5. Best ranks site fee-adjusted prices; reported liquidity can be unknown.'};
    },
    async compareBookPrices(args, access) {
      accessCheck(args,access);
      const scope=args.scope || 'main', prop=market(args.market,args.sport), books=selectedBooks(args.books);
      if (!['main','player_props'].includes(scope) || !args.game || !['away','home','draw','over','under'].includes(args.side) ||
          scope === 'player_props' && (!args.player || !ODDS_SPORTS.includes(args.sport))) throw new Error('Incomplete selection');
      const dataset=scope === 'main' ? `${args.sport}_main` : oddsDataset(args.sport,prop);
      const raw=await read(dataset,access.signal), feed=normalizeOddsFeed(raw,dataset), time=now();
      const line=scope === 'main' && /(?:^|_)spread$/.test(prop) && args.side === 'home' ? -args.line : args.line;
      const matches=marketSelections(feed,args.sport,scope,time).filter(row => row.game === clean(args.game) && row.market === prop &&
        (scope === 'main' || row.player === clean(args.player)) && row.sides.includes(args.side) &&
        (args.line == null || row.line === line) && (!args.id || row.id === args.id) &&
        (!args.starts_at || Date.parse(args.starts_at) === Date.parse(row.starts_at)));
      const base={...feedClock(time),snapshot:raw.snapshot};
      if (matches.length !== 1) return {...base,status:matches.length ? 'ambiguous_selection' : 'not_found',
        total_matches:matches.length,candidates:matches.slice(0,10).map(selectionInfo),
        note:'Use an exact line, start time or id to identify one selection. Spread input is the requested side’s handicap.'};
      const quotes=rankedQuotes(matches[0],args.side,books);
      return {...base,status:'ok',selection:selectionInfo(matches[0]),side:args.side,quotes,best:quotes.find(q => q.eligible) || null,
        note:'Raw American odds and site fee-adjusted estimates are distinct. Best excludes stale/unknown-time quotes and zero reported liquidity. Unknown liquidity is not proof of availability. Fees use the existing site model; fills and account limits may differ.'};
    },
    async getMarketDepth(args, access) {
      accessCheck(args,access);
      return readMarketDepth({...args,game:clean(args.game),player:clean(args.player),market:market(args.market,args.sport)},access,
        {getEV,getSnapshotMetadata,engines:depthEngines,now});
    },
    async searchArbsAndMiddles(args, access) {
      accessCheck(args,access);
      if (!Object.hasOwn(arbitrage.SPORTS,args.sport)) throw new Error('Unsupported arbitrage sport');
      const books=selectedBooks(args.books), options=arbitrage.arbQuery({...args,limit:cap(args.limit,5,8),books:books?.join(',')});
      const feeds=Object.fromEntries(await Promise.all(arbitrage.requestedFeeds(options).map(async ({dataset}) => {
        try { const payload=await read(dataset,access.signal); return [dataset,{payload,...payload.snapshot}]; }
        catch { access.signal?.throwIfAborted(); return [dataset,{error:'unavailable'}]; }
      })));
      access.signal?.throwIfAborted();
      const {books:catalogBooks,sports,props,...report}=arbitrage.arbResponse(feeds,options,now());
      return {...report,scope:'player_props',supported_markets:props.map(prop => prop.value),
        note:'Uses the site’s existing player-prop arbitrage/middle engine, fees and settlement assumptions. Main markets are not supported by this engine. Middles can lose outside the middle; inspect worst_profit. Snapshot prices and stakes do not guarantee fills.'};
    },
    async getDataStatus(args, access) {
      accessCheck(args,access);
      const category=args.category || 'all';
      if (!['all','main','props','movement','depth'].includes(category)) throw new Error('Invalid category');
      const datasets=[];
      if (['all','main'].includes(category)) datasets.push([`${args.sport}_main`,true]);
      if (['all','props'].includes(category) && ODDS_SPORTS.includes(args.sport)) datasets.push(...oddsDatasets(args.sport).map(key => [key,true]));
      if (['all','movement'].includes(category)) datasets.push([`line_movement_${args.sport}`,false]);
      if (['all','depth'].includes(category)) {
        if (DEPTH_SPORTS.includes(args.sport)) datasets.push([`${args.sport}_main_depth`,false]);
        const propDepth={nba:'nba_props_depth',nhl:'atgs_depth',nfl:'attd_depth',mlb:'homers_depth'}[args.sport];
        if (propDepth) datasets.push([propDepth,false]);
      }
      const rows=await Promise.all(datasets.map(async ([dataset,inspect]) => {
        try {
          const feed=inspect ? await read(dataset,access.signal) : null, info=feed?.snapshot || await metadata(dataset,access.signal), time=now();
          const published=Date.parse(info.published_at), age=Number.isFinite(published) ? (time-published)/60000 : null;
          const books=feed ? [...new Set(feed.data.filter(row => !row.blurred).flatMap(row => Object.keys(row.bookOdds || {}).filter(book =>
            !(book === 'circa' && row.circa_blurred) && String(row.bookOdds[book] ?? '').split('/').some(value => validRawOdds(value) !== null))))]
            .filter(book => {try {return selectedBooks([book])?.[0] === book;} catch {return false;}}) : [];
          return {...info,status:'available',publication_age_minutes:age,publication_time_status:age === null ? 'unknown' : age < -1 ? 'future' : 'valid',
            quote_status:inspect ? 'inspected_book_timestamps' : 'not_inspected',row_count:feed?.data.length ?? null,
            books:books.map(book => ({book,...quoteTiming(feed,book,time)}))};
        } catch { access.signal?.throwIfAborted(); return {dataset,status:'unavailable',quote_status:'unknown'}; }
      }));
      let refresh=null;
      try {
        const schedule=await snapshots.read({request:{props:'refresh_intervals'},expected:'refresh_intervals',kind:'schedule',signal:access.signal,
          prepare:value => {
            if (value.version !== 1 || !Number.isFinite(Date.parse(value.configured_at)) || !Array.isArray(value.sports) || value.sports.length > 12) throw new Error('Invalid schedule');
            return {configured_at:value.configured_at,sports:value.sports.filter(row => MOVEMENT_SPORTS.includes(row.sport) &&
              typeof row.interval_seconds === 'number' && Number.isFinite(row.interval_seconds) && row.interval_seconds > 0)
              .map(row => ({sport:row.sport,interval_seconds:row.interval_seconds}))};
          }});
        const item=schedule.sports.find(row => row.sport === args.sport);
        if (item) refresh={...item,configured_at:schedule.configured_at};
      } catch { access.signal?.throwIfAborted(); }
      return {...feedClock(now()),sport:args.sport,category,rows,configured_refresh:refresh,
        note:'Publication time is not quote time. Fresh book timestamps do not prove every row is current. Depth/movement entries are not inspected here; use their tools for selection freshness. Refresh settings describe a schedule, not scraper health or a guaranteed next update.'};
    },
    stats:() => snapshots.stats(),
  };
}
