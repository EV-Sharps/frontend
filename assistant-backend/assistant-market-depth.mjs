import { numeric } from './assistant-market-prices.mjs';

export const DEPTH_SPORTS = ['nba','nhl','nfl','mlb','wnba','ncaaf'];
export function depthDataset(sport, scope, market) {
  if (scope === 'main' && DEPTH_SPORTS.includes(sport) && ['ml','spread','total','away_total','home_total'].includes(market)) return `${sport}_main_depth`;
  if (scope === 'player_props' && sport === 'nba' && ['pts','reb','ast','3ptm','dd'].includes(market)) return 'nba_props_depth';
  return scope === 'player_props' ? ({'nhl:atgs':'atgs_depth','nfl:attd':'attd_depth','mlb:hr':'homers_depth'})[`${sport}:${market}`] || null : null;
}

const american = p => p <= .5 ? (1/p-1)*100 : -100*p/(1-p);
function orderLevel(order, book, takeable) {
  const p = numeric(order.probability), stake = numeric(order.stake_usd), opposite = numeric(order.opposite_stake_usd), payout = numeric(order.payout_usd);
  if (!(p > 0 && p < 1 && stake > 0 && opposite > 0 && payout > 0 && payout <= 1e12) ||
      Math.abs(stake-p*payout) > .00002 || Math.abs(opposite-(1-p)*payout) > .00002 || Math.abs(stake+opposite-payout) > .00002) throw new Error('Invalid depth amounts');
  const contracts = order.contracts === undefined ? null : numeric(order.contracts);
  if (order.contracts !== undefined && (!(contracts > 0) || book === 'nv' && !Number.isInteger(contracts) ||
      Math.abs(contracts/(book === 'nv' ? 100 : 1)-payout) > .00002)) throw new Error('Invalid depth contracts');
  const probability = takeable ? 1-p : p;
  return {probability,raw_odds:Math.round(american(probability)*100)/100,
    available_stake_usd:takeable ? opposite : stake,payout_usd:payout};
}

export async function readMarketDepth(args, access, {getEV,getSnapshotMetadata,engines,now}) {
  const {sport,scope,market,game,player,starts_at,mode='takeable',limit=10} = args;
  const dataset = depthDataset(sport,scope,market);
  if (!dataset) return {status:'unsupported',coverage:'Main: NBA/NHL/NFL/MLB/WNBA/NCAAF moneylines, spreads and totals. Props: NBA pts/reb/ast/3ptm/dd; NHL ATGS, NFL ATTD and MLB HR.'};
  const line = numeric(args.line), expected = Date.parse(starts_at);
  if (!Number.isFinite(expected) || !/(Z|[+-]\d\d:\d\d)$/.test(starts_at) || line === null || Math.abs(line) > 10000 ||
      market === 'ml' && line !== .5 || scope === 'player_props' && (!player || line <= 0 || line % 1 !== .5 || line >= 200) ||
      ['atgs','attd','hr','dd'].includes(market) && line !== .5 || !Number.isInteger(limit) || limit < 1 || limit > 20 ||
      !['takeable','resting'].includes(mode)) throw new Error('Invalid depth selection');
  const books = args.books?.length ? [...new Set(args.books)] : ['nv','kal','px'];
  if (books.some(book => !['nv','kal','px'].includes(book))) throw new Error('Invalid exchange');
  const engine = engines[scope === 'main' ? 'main' : sport === 'nba' ? 'nba' : 'scorer'];
  const buffer = await getEV({props:dataset,free:false}); access.signal?.throwIfAborted();
  const metadata = getSnapshotMetadata(buffer);
  if (metadata?.dataset !== dataset || !Number.isFinite(Date.parse(metadata.version))) throw new Error('Unavailable depth snapshot');
  const {payload} = engine.readSnapshot(buffer,sport), observedNow = now();
  const result = {status:'unavailable',sport,scope,market,game,player:player || null,line,starts_at,mode,
    as_of:new Date(observedNow).toISOString(),dataset,published_at:metadata.publishedAt || metadata.version,sources:[],
    note:mode === 'takeable' ? 'Prices and stakes before fees, derived from orders on the opposite outcome. These snapshots do not guarantee a fill.' : 'Resting bids want the named outcome; these are pending orders, not completed trades or available offers. Prices and stakes before fees.'};
  if (Date.parse(payload.times?.[game]) !== expected || expected <= observedNow) return result;
  for (const book of books) {
    try {
      const root = Object.hasOwn(payload.data,book) ? payload.data[book]?.[game] : null;
      const raw = scope === 'main' ? root?.[market]?.[String(line)] : sport === 'nba' ? root?.[market]?.[player]?.[String(line)] : root?.[player];
      if (!raw) { result.sources.push({book,status:'unavailable'}); continue; }
      const entry = scope === 'main' ? engine.readEntry(raw,book,market,String(line)) : sport === 'nba' ? engine.readEntry(raw,book,player,market,String(line)) : engine.readEntry(raw,book);
      if (!engine.current(entry,expected,book,observedNow)) { result.sources.push({book,status:'stale_or_expired'}); continue; }
      if (new Set(entry.sides.map(side => side.outcome_id)).size !== 2) throw new Error('Ambiguous outcomes');
      const sides = entry.sides.map((side,index) => {
        const resting = entry.sides[mode === 'takeable' ? 1-index : index];
        const levels = resting.orders.map(order => orderLevel(order,book,mode === 'takeable'));
        if (new Set(levels.map(level => level.probability)).size !== levels.length) throw new Error('Duplicate depth levels');
        levels.sort((a,b) => mode === 'takeable' ? a.probability-b.probability : b.probability-a.probability);
        return {side:side.side,label:side.label,levels:levels.slice(0,limit),captured_levels:levels.length,
          truncated:resting.truncated || levels.length > limit,captured_stake_usd:levels.reduce((sum,level) => sum+level.available_stake_usd,0)};
      });
      result.sources.push({book,status:'current',market_id:entry.market_id,event_id:entry.event_id,
        updated_at:entry.updated,expires_at:entry.expires_at,sides});
    } catch { result.sources.push({book,status:'invalid_entry'}); }
  }
  result.status = result.sources.some(source => source.status === 'current') ? 'ok' : 'unavailable';
  return result;
}
