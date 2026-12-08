import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import * as arbitrage from '../../api/arb.mjs';
import * as mainDepth from '../../api/main_depth_route.mjs';
import * as nbaDepth from '../../api/nba_prop_depth_route.mjs';
import * as scorerDepth from '../../api/atgs_depth_route.mjs';
import { createMarketDataService } from './assistant-market-data.mjs';
import { createAssistantTools } from './assistant-tools.mjs';
import { effectivePrice } from './assistant-odds.mjs';

const NOW=Date.parse('2026-12-08T22:00:00Z'), iso=value => new Date(value).toISOString(), START=iso(NOW+3600000);
const access={tier:'sharp'}, GAME='bos @ ny', PLAYER='example player';
const depthEngines=Object.fromEntries([['main',mainDepth],['nba',nbaDepth],['scorer',scorerDepth]].map(([key,engine]) => [key,{
  readSnapshot:engine.readDepthSnapshot,readEntry:engine.readDepthEntry,
  current:(entry,start,book,time) => key === 'scorer' ? engine.depthIsCurrent(entry,start,book,time) : engine.depthIsCurrent(entry,start,time),
}]));
const row=(changes={}) => ({game:GAME,prop:'spread',handicap:-3.5,dt:'2026-12-08',bookOdds:{dk:'-110/-110',fd:'-105/-115'},...changes});
const feed=(rows=[row()],changes={}) => ({data:rows,times:{[GAME]:START},updated:{dk:iso(NOW),fd:iso(NOW),nv:iso(NOW),px:iso(NOW),kal:iso(NOW),circa:iso(NOW)},...changes});
function fixture(initial={nba_main:feed()}) {
  let time=NOW; const feeds=new Map(), meta=new WeakMap(), calls=[];
  const put=(dataset,payload,expected=dataset) => { const buffer=gzipSync(JSON.stringify(payload)); feeds.set(dataset,buffer); meta.set(buffer,{dataset:expected,version:iso(time),publishedAt:iso(time)}); };
  Object.entries(initial).forEach(([key,payload]) => put(key,payload));
  const service=createMarketDataService({getEV:async args => {calls.push(args); if (!feeds.has(args.props)) throw new Error('Missing snapshot'); return feeds.get(args.props);},
    getSnapshotMetadata:buffer => meta.get(buffer),arbitrage,depthEngines,now:() => time});
  return {service,calls,put,time:value => {time=value;}};
}
const compare=extra => ({sport:'nba',scope:'main',game:GAME,market:'spread',line:-3.5,side:'away',...extra});
test('main display rows preserve away/home quote order and negate only the home handicap',async () => {
  const f=fixture({nba_main:feed([row(),row({under:true,handicap:3.5})])});
  const report=await f.service.searchMainMarkets({sport:'nba'},access);
  assert.equal(report.total_matches,1); assert.equal(report.rows[0].line,-3.5);
  assert.equal(report.rows[0].outcomes[1].line,3.5);
  assert.equal((await f.service.compareBookPrices(compare({side:'home',line:3.5}),access)).best.raw_odds,-110);
  assert.equal((await f.service.compareBookPrices(compare({side:'home'}),access)).status,'not_found');
  assert.equal(f.service.stats().decodes,1);
});
test('three-way soccer moneylines use away/draw/home, reject missing draw slots and retain period/team totals',async () => {
  const f=fixture({soccer_main:feed([row({prop:'ml',bookOdds:{dk:'180/220/150',fd:'200/160'}}),
    row({prop:'1h_total',handicap:1.5}),row({prop:'home_total',handicap:2.5})])});
  const report=await f.service.searchMainMarkets({sport:'soccer'},access);
  assert.equal(report.total_matches,3);
  const ml=report.rows.find(row => row.market === 'ml');
  assert.deepEqual(ml.sides,['away','draw','home']); assert.equal(ml.outcomes[2].best.raw_odds,150);
  assert.equal(ml.outcomes[1].best.raw_odds,220); assert.equal(ml.outcomes[0].eligible_books,1);
});
test('alternate lines and event ids stay separate and ambiguous comparisons require a choice',async () => {
  const f=fixture({nba_main:feed([row(),row({handicap:-4.5}),row({gameId:'different event'})])});
  assert.equal((await f.service.searchMainMarkets({sport:'nba'},access)).total_matches,3);
  const ambiguous=await f.service.compareBookPrices(compare({line:undefined}),access);
  assert.equal(ambiguous.status,'ambiguous_selection'); assert.equal(ambiguous.total_matches,3);
  const chosen=await f.service.compareBookPrices(compare({id:ambiguous.candidates[0].id}),access);
  assert.equal(chosen.status,'ok'); assert.equal(chosen.selection.id,ambiguous.candidates[0].id);
});
test('conflicting prices are excluded, complementary duplicates merge, and blurred Circa never wins',async () => {
  const f=fixture({nba_main:feed([row({bookOdds:{dk:'110/',circa:'300/-400'}}),
    row({bookOdds:{dk:'/120',fd:'150/-180'},circa_blurred:true}),row({bookOdds:{fd:'160/-190'}}),
    row({handicap:-9.5,blurred:true,bookOdds:{dk:'300/-400'}})])});
  const result=await f.service.compareBookPrices(compare(),access);
  assert.deepEqual(result.quotes.map(q => q.book),['dk']); assert.equal(result.best.raw_odds,110);
  assert.equal(result.selection.excluded_conflicting_quotes,2);
  assert.equal((await f.service.compareBookPrices(compare({side:'home',line:3.5}),access)).best.raw_odds,120);
  assert.equal((await f.service.searchMainMarkets({sport:'nba'},access)).total_matches,1);
});
test('fee estimates match the site and zero or stale liquidity cannot win; unknown remains unknown',async () => {
  const f=fixture({nba_main:feed([row({bookOdds:{dk:'110/-130',nv:'130/-150',px:'125/-145',kal:'140/-160',fd:'300/-400'},liquidity:{fd:[0,100],nv:[100,100]}})])});
  const result=await f.service.compareBookPrices(compare(),access);
  for (const quote of result.quotes) assert.equal(quote.effective_odds,effectivePrice(quote.raw_odds,quote.book,'2026-12-08'));
  assert.notEqual(result.best.book,'fd'); assert.equal(result.quotes.find(q => q.book === 'dk').liquidity_status,'unknown');
  f.time(NOW+11*60000);
  assert.equal((await f.service.compareBookPrices(compare(),access)).best,null);
  assert.equal((await f.service.searchMainMarkets({sport:'nba'},access)).total_matches,0);
});
test('missing, started, conflicting and mismatched-date event times cannot appear as upcoming',async () => {
  for (const changes of [{times:{}},{times:{[GAME]:iso(NOW)}},{data:[row({start:iso(NOW+7200000)})]},
    {data:[row({dt:'2026-12-09'})]},{data:[row({sport:'nhl'})]}]) {
    const f=fixture({nba_main:feed([row()],changes)});
    assert.equal((await f.service.searchMainMarkets({sport:'nba'},access)).total_matches,0);
  }
});
test('props use exact player identity and scorer feeds normalize their omitted fixed threshold',async () => {
  const f=fixture({nba:feed([row({player:PLAYER,prop:'pts',handicap:24.5}),row({player:'another player',prop:'pts',handicap:24.5})]),
    atgs:feed([row({player:PLAYER,prop:undefined,handicap:undefined})])});
  assert.equal((await f.service.compareBookPrices(compare({scope:'player_props',player:PLAYER,market:'pts',line:24.5,side:'over'}),access)).status,'ok');
  assert.equal((await f.service.compareBookPrices(compare({scope:'player_props',player:'example',market:'pts',line:24.5,side:'over'}),access)).status,'not_found');
  const scorer=await f.service.compareBookPrices(compare({sport:'nhl',scope:'player_props',player:PLAYER,market:'atgs',line:.5,side:'over'}),access);
  assert.equal(scorer.status,'ok'); assert.equal(scorer.snapshot.dataset,'atgs');
});
test('Sharp authorization and dataset allowlists precede all storage access, including warm caches',async () => {
  const f=fixture(); await f.service.searchMainMarkets({sport:'nba'},access); const count=f.calls.length;
  for (const method of ['searchMainMarkets','compareBookPrices','getMarketDepth','searchArbsAndMiddles','getDataStatus']) {
    for (const tier of ['free','analyst','admin',undefined]) await assert.rejects(f.service[method]({sport:'nba'},{tier}),/Sharp/);
    await assert.rejects(f.service[method]({sport:'..\\private'},access),/Unsupported/);
    const signal=AbortSignal.abort(); await assert.rejects(f.service[method]({sport:'nba'},{...access,signal}));
  }
  assert.equal(f.calls.length,count);
  await assert.rejects(f.service.compareBookPrices(compare({market:'constructor'}),access));
});
test('mismatched fallback datasets fail closed',async () => {
  const f=fixture(); f.put('nba_main',feed(),'nba_main_free');
  await assert.rejects(f.service.searchMainMarkets({sport:'nba'},access),/Wrong/);
});
test('large feeds retain compact quotes within the cache budget and share concurrent decodes',async () => {
  const f=fixture({nba_main:feed([row({charts:'x'.repeat(18*1024*1024)})])});
  await Promise.all(Array.from({length:12},() => f.service.searchMainMarkets({sport:'nba'},access)));
  await f.service.searchMainMarkets({sport:'nba'},access);
  assert.equal(f.service.stats().decodes,1); assert.equal(f.service.stats().entries,1);
  assert.ok(f.service.stats().estimated_bytes < 10000);
});

function depthEntry(changes={}) {
  return {schema_version:1,market_id:'market',event_id:'event',prop:'spread',line:'-3.5',
    updated:iso(NOW-60000),expires_at:iso(NOW+240000),starts_at:START,
    sides:['away','home'].map((side,index) => ({side,label:side,outcome_id:side,truncated:false,
      orders:[{probability:index ? '0.8' : '0.4',odds:index ? -400 : 150,opposite_odds:index ? 400 : -150,
        stake_usd:index ? '80' : '40',opposite_stake_usd:index ? '20' : '60',payout_usd:'100',contracts:10000}]})),...changes};
}
function depthFixture(entry=depthEntry()) {
  return fixture({nba_main_depth:{schemaVersion:1,sport:'nba',times:{[GAME]:START},data:{nv:{[GAME]:{spread:{'-3.5':entry}}}}}});
}
const depthArgs={sport:'nba',scope:'main',game:GAME,market:'spread',line:-3.5,starts_at:START,books:['nv']};
test('takeable depth flips outcome, probability and stake; resting mode keeps pending bid identity',async () => {
  const f=depthFixture(); const report=await f.service.getMarketDepth(depthArgs,access);
  assert.equal(report.status,'ok'); const away=report.sources[0].sides.find(side => side.side === 'away').levels[0];
  assert.equal(away.raw_odds,400); assert.equal(away.available_stake_usd,20);
  assert.ok(Math.abs(away.probability-.2)<1e-8);
  const resting=await f.service.getMarketDepth({...depthArgs,mode:'resting'},access);
  assert.equal(resting.sources[0].sides[0].levels[0].raw_odds,150);
  assert.equal(resting.sources[0].sides[0].levels[0].available_stake_usd,40);
});
test('depth validates money consistency, expires while reusing a snapshot and requires the exact event start',async () => {
  const bad=depthEntry(); bad.sides[0].orders[0].stake_usd='999';
  assert.equal((await depthFixture(bad).service.getMarketDepth(depthArgs,access)).sources[0].status,'invalid_entry');
  const f=depthFixture(); f.time(NOW+5*60000);
  assert.equal((await f.service.getMarketDepth(depthArgs,access)).sources[0].status,'stale_or_expired');
  assert.equal((await depthFixture().service.getMarketDepth({...depthArgs,starts_at:iso(NOW+7200000)},access)).status,'unavailable');
  const future=depthEntry({updated:iso(NOW+1000)});
  assert.equal((await depthFixture(future).service.getMarketDepth(depthArgs,access)).status,'unavailable');
});
test('depth routes NBA props and the three scorer sports through their existing validators',async () => {
  for (const [sport,market,dataset] of [['nba','pts','nba_props_depth'],['nhl','atgs','atgs_depth'],['nfl','attd','attd_depth'],['mlb','hr','homers_depth']]) {
    const line=sport === 'nba' ? 24.5 : .5, entry=depthEntry({prop:market,line:String(line),player:PLAYER});
    entry.sides.forEach((side,index) => {side.side=index ? 'under' : 'over';});
    const f=fixture({[dataset]:{schemaVersion:1,sport,times:{[GAME]:START},data:{nv:{[GAME]:sport === 'nba' ? {[market]:{[PLAYER]:{[line]:entry}}} : {[PLAYER]:entry}}}}});
    const result=await f.service.getMarketDepth({...depthArgs,sport,market,line,scope:'player_props',player:PLAYER},access);
    assert.equal(result.status,'ok',dataset); assert.equal(result.dataset,dataset);
  }
});
test('depth reports unsupported coverage without storage and labels capped levels',async () => {
  const f=depthFixture(); const entry=depthEntry(); entry.sides[1].truncated=true;
  f.put('nba_main_depth',{schemaVersion:1,sport:'nba',times:{[GAME]:START},data:{nv:{[GAME]:{spread:{'-3.5':entry}}}}});
  assert.equal((await f.service.getMarketDepth({...depthArgs,limit:1},access)).sources[0].sides[0].truncated,true);
  const reads=f.calls.length;
  assert.equal((await f.service.getMarketDepth({...depthArgs,sport:'soccer'},access)).status,'unsupported');
  assert.equal(f.calls.length,reads);
});

test('arb results exactly reuse engine sizing, fees and settlement; missing feeds remain coverage failures',async () => {
  const payload=feed([row({player:PLAYER,prop:'pass_td',handicap:2.5,bookOdds:{fd:'240/-400',dk:'200/-120'}})]);
  const f=fixture({nfl:payload}), args={sport:'nfl',limit:5};
  const result=await f.service.searchArbsAndMiddles(args,access), expected=arbitrage.arbResponse({nfl:{payload}},arbitrage.arbQuery(args),NOW);
  assert.deepEqual(result.plays,expected.plays); assert.equal(result.plays[0].worst_profit,19.1);
  assert.equal(result.coverage.filter(row => row.status === 'unavailable').length,2);
  assert.equal(result.scope,'player_props'); f.time(NOW+11*60000);
  assert.equal((await f.service.searchArbsAndMiddles(args,access)).plays.length,0);
});
test('middle results preserve negative worst case and exchange liquidity requirements',async () => {
  const payload=feed([row({player:PLAYER,prop:'pts',handicap:24.5,bookOdds:{dk:'-110/'}}),row({player:PLAYER,prop:'pts',handicap:27.5,bookOdds:{fd:'/-110'}})]);
  const f=fixture({nba:payload});
  const result=await f.service.searchArbsAndMiddles({sport:'nba',type:'middle'},access);
  assert.ok(result.plays.length); assert.ok(result.plays[0].worst_profit<0); assert.ok(result.plays[0].middle_hit_profit>0);
  const exchange=fixture({nba:feed([row({player:PLAYER,prop:'pts',handicap:24.5,bookOdds:{dk:'300/-400',nv:'200/-120'}})])});
  assert.equal((await exchange.service.searchArbsAndMiddles({sport:'nba'},access)).plays.length,0);
  assert.ok((await exchange.service.searchArbsAndMiddles({sport:'nba',liquidity:'any'},access)).plays.length);
});
test('arb adapter does not synthesize missing scorer markets or thresholds the engine would reject',async () => {
  const payload=feed([row({player:PLAYER,prop:undefined,handicap:undefined,bookOdds:{fd:'240/-400',dk:'200/-120'}})]);
  const result=await fixture({atgs:payload}).service.searchArbsAndMiddles({sport:'nhl'},access);
  assert.equal(result.plays.length,0);
});
test('data status distinguishes missing/empty/publication/quotes and sanitizes refresh settings',async () => {
  const f=fixture({nba_main:feed([]),nba:feed([row({player:PLAYER})],{updated:{dk:iso(NOW-3600000),fd:iso(NOW-3600000)}}),
    line_movement_nba:{},refresh_intervals:{version:1,configured_at:iso(NOW),secret:'never return',sports:[{sport:'nba',label:'NBA',interval_seconds:60,secret:'never return'}]}});
  const result=await f.service.getDataStatus({sport:'nba'},access);
  const empty=result.rows.find(row => row.dataset === 'nba_main'), props=result.rows.find(row => row.dataset === 'nba');
  assert.equal(empty.status,'available'); assert.equal(empty.row_count,0);
  assert.equal(props.publication_age_minutes,0); assert.equal(props.books[0].fresh,false); assert.equal(props.books[0].age_minutes,60);
  assert.equal(result.rows.find(row => row.dataset === 'line_movement_nba').quote_status,'not_inspected');
  assert.equal(result.rows.find(row => row.dataset === 'nba_main_depth').status,'unavailable');
  assert.equal(result.configured_refresh.interval_seconds,60); assert.ok(!JSON.stringify(result).includes('never return'));
});
test('MCP schemas reject invalid selection shapes and execute the five tools through a real client',async t => {
  const f=fixture({nba_main:feed(),nba:feed([])}), client=await createAssistantTools({tier:'sharp',marketServices:f.service,
    readOdds:async () => feed([]),readPresets:async () => ({}),now:() => NOW});
  t.after(() => client.close());
  const calls=[['search_main_markets',{sport:'nba'}],['compare_book_prices',compare()],['get_market_depth',{...depthArgs,sport:'soccer'}],
    ['search_arbs_and_middles',{sport:'nba'}],['get_data_status',{sport:'nba'}]];
  for (const [name,args] of calls) {
    assert.ok(client.definitions.some(tool => tool.name === name));
    const result=await client.call(name,args); assert.equal(result.isError,undefined,JSON.stringify(result));
    assert.ok(result.source.url.startsWith('https://evsharps.com/'));
  }
  const bad=await client.call('get_market_depth',{...depthArgs,books:['dk']}); assert.equal(bad.isError,true);
  const extra=await client.call('search_main_markets',{sport:'nba',dataset:'private'}); assert.equal(extra.isError,true);
});
