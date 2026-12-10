import { createHash } from 'node:crypto';
import { feedTimestamp, easternDay, quoteTiming, effectivePrice, bettingBookCode, referenceBookCode } from './assistant-odds.mjs';

export const MAIN_MARKET = /^(?:(?:[1-9][hqp]|f[1-9])_)?(?:ml|spread|total|away_total|home_total)$|^(?:rfi|gift|giff)$/;
export const clean = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';
export const numeric = value => ['number', 'string'].includes(typeof value) && /^[+-]?\d+(?:\.\d+)?$/.test(String(value).trim()) && Number.isFinite(Number(value)) ? Number(value) : null;
const fields = ['player','playerId','team','opp','sport','game','gameId','start','dt','date','main','prop','handicap','under','ouIdx','bookOdds','liquidity','links','blurred','circa_blurred'];

export function compactMarketFeed(feed) {
  if (!feed.data || typeof feed.data !== 'object') throw new Error('Invalid market feed');
  return { updated: feed.updated, times: feed.times, data: Object.values(feed.data).map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid market row');
    return Object.fromEntries(fields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
  }) };
}

export function selectedBooks(books) {
  if (books === undefined) return null;
  if (!Array.isArray(books) || books.length > 24) throw new Error('Invalid books');
  const codes = [...new Set(books.map(bettingBookCode))];
  if (codes.includes('best')) throw new Error('Choose specific books');
  return codes.length ? codes : null;
}

export function validRawOdds(value) {
  const n = numeric(value);
  return n !== null && Math.abs(n) >= 100 && Math.abs(n) < 100000 && ![-20000,-10660].includes(n) ? n : null;
}

function prices(value, count) {
  const parts = ['string','number'].includes(typeof value) ? String(value).split('/') : [];
  // Three-way markets must explicitly contain the draw slot.
  if (parts.length > count || count === 3 && parts.length !== 3) return [];
  return Array.from({length:count}, (_, index) => validRawOdds(parts[index]));
}

export function marketSelections(feed, sport, scope, now, referenceBooks = []) {
  const references = new Set(referenceBooks.map(referenceBookCode));
  const groups = new Map();
  for (const row of feed.data) {
    if (row.blurred) continue;
    const game = clean(row.game), player = clean(row.player), market = clean(row.prop);
    const main = !player && MAIN_MARKET.test(market);
    if ((scope === 'main') !== main || !main && (!player || row.main) || row.sport && clean(row.sport) !== sport) continue;
    if (game.split(' @ ').length !== 2 || game.split(' @ ').some(team => !team)) continue;
    const start = feedTimestamp(feed.times?.[row.game]);
    if (start === null || start <= now || row.start && feedTimestamp(row.start) !== start ||
        [row.dt,row.date].some(date => date && String(date).slice(0,10) !== easternDay(start))) continue;
    const ml = /(?:^|_)ml$/.test(market), spread = /(?:^|_)spread$/.test(market);
    let line = ml ? .5 : numeric(row.handicap);
    if (line === null || Math.abs(line) > 10000 || !main && !market) continue;
    if (spread && (row.under === true || row.under === 'true' || Number(row.ouIdx) === 1)) line = -line;
    const sides = ml && ['soccer','cup'].includes(sport) ? ['away','draw','home'] : ml || spread ? ['away','home'] : ['over','under'];
    const identity = [sport,game,start,row.gameId ?? null,player,row.playerId ?? null,market,line];
    const key = JSON.stringify(identity);
    if (!groups.has(key)) groups.set(key, { id:createHash('sha256').update(key).digest('hex').slice(0,24), sport, scope,
      game, event_id:row.gameId ?? null, starts_at:new Date(start).toISOString(), player:player || null,
      player_id:row.playerId ?? null, market, line, sides, quotes:new Map(), conflicts:new Set(), blocked:new Set() });
    const group = groups.get(key);
    if (row.circa_blurred) group.blocked.add('circa');
    for (const [book,value] of Object.entries(row.bookOdds || {})) {
      try { if (references.has(book) ? referenceBookCode(book) !== book : bettingBookCode(book) !== book || book === 'best') continue; } catch { continue; }
      const odds = prices(value, sides.length);
      sides.forEach((side,index) => {
        if (odds[index] == null) return;
        const quoteKey = `${book}:${side}`, previous = group.quotes.get(quoteKey);
        if (previous && references.has(book)) previous.one_sided_source &&= !String(value).includes('/');
        const rawLiquidity = numeric(row.liquidity?.[book]?.[index]);
        const liquidity = rawLiquidity !== null && rawLiquidity >= 0 ? rawLiquidity : null;
        if (previous && previous.raw_odds !== odds[index]) group.conflicts.add(quoteKey);
        else if (previous) previous.available_stake_usd = previous.available_stake_usd === null || liquidity === null ? null : Math.min(previous.available_stake_usd, liquidity);
        else group.quotes.set(quoteKey, {book,side,raw_odds:odds[index],available_stake_usd:liquidity,
          ...(references.has(book) ? {one_sided_source:!String(value).includes('/')} : {})});
      });
    }
  }
  return [...groups.values()].map(({quotes,conflicts,blocked,...group}) => ({...group,
    excluded_conflicting_quotes:conflicts.size,
    quotes:[...quotes].filter(([key,q]) => !conflicts.has(key) && !blocked.has(q.book)).map(([,q]) => {
      const timing = quoteTiming(feed,q.book,now), price = effectivePrice(q.raw_odds,q.book,easternDay(now));
      return {...q,...timing,effective_odds:price,eligible:timing.fresh && q.available_stake_usd !== 0 && price !== null,
        liquidity_status:q.available_stake_usd === null ? 'unknown' : 'reported',
        fee_model:['nv','kal','px'].includes(q.book) ? 'site_fee_estimate' : 'no_site_fee_adjustment'};
    }) }));
}

export const decimalOdds = odds => odds > 0 ? 1 + odds/100 : 1 + 100/-odds;
export function rankedQuotes(selection, side, books) {
  return selection.quotes.filter(q => q.side === side && (!books || books.includes(q.book)))
    .sort((a,b) => Number(b.eligible)-Number(a.eligible) || decimalOdds(b.effective_odds)-decimalOdds(a.effective_odds) || a.book.localeCompare(b.book));
}
export function selectionInfo({quotes,...selection}) { return selection; }
