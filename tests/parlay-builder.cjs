const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../parlay-builder.js');
const NOW = Date.parse('2026-12-11T18:00:00Z');
const context = {sport: 'nhl', page: 'atgs', updated: {fd: '2026-12-11T17:59:00Z', dk: '2026-12-11T17:59:00Z', kal: '2026-12-11T17:59:00Z'}};
const row = (overrides = {}) => ({player: 'alpha', team: 'tor', sport: 'nhl', game: 'tor @ bos',
  dt: '2026-12-11', start: '2026-12-11T23:00:00Z', prop: 'atgs', handicap: .5, under: false,
  implied: 25, bookOdds: {fd: '400/-600', dk: '350/-500'}, ...overrides});
const leg = (overrides, ctx = context) => P.makeLeg(row(overrides), ctx);
const mult = (market, under) => {
  const [overPrice,underPrice] = market.split('/').map(P.decimal);
  return (1 / (under ? underPrice : overPrice)) / (1 / overPrice + 1 / underPrice);
};

test('combines every leg at the same book, never best prices from different books', () => {
  const value = P.calculate([leg(), leg({player:'bravo',game:'nyr @ nj', team:'nyr',bookOdds:{fd:'200/-300',dk:'300/-450'}})], NOW);
  assert.deepEqual(value.prices.map(p => [p.book, p.odds]), [['dk', 1700], ['fd', 1400]]);
  assert.equal(value.probability, .0625);
  assert.equal(value.fairOdds, 1500);
  assert.equal(value.prices[0].ev, 12.5);
});
test('recommended Kelly sizes the combined price with the chosen fraction and floors negative edges at zero', () => {
  const price = P.calculate([leg(), leg({player:'bravo',game:'nyr @ nj',team:'nyr'})],NOW).prices[0];
  assert.equal(P.recommendedKelly(price,.25), .5859375);
  assert.equal(P.recommendedKelly(price,.5), 1.171875);
  assert.equal(P.recommendedKelly({decimal:15,ev:-6.25},.25), 0);
  assert.equal(P.recommendedKelly({decimal:15,ev:0},.25), 0);
  for (const ev of [null,undefined,NaN,Infinity]) assert.equal(P.recommendedKelly({decimal:25,ev},.25),null);
  for (const fraction of [0,-1,2,null,NaN]) assert.equal(P.recommendedKelly(price,fraction),null);
  assert.equal(P.recommendedKelly(undefined,.25),null);
});
test('single-book fair value devigs each leg and changes EV/Kelly without changing offered prices', () => {
  const legs = [leg(),leg({game:'nyr @ nj',team:'nyr',player:'bravo'})];
  const table = P.calculate(legs,NOW), fd = P.calculate(legs,NOW,'fd',mult);
  const probability = mult('400/-600',false) ** 2;
  assert.equal(fd.probability,probability);
  assert.equal(fd.fairOdds,P.american(1/probability));
  assert.deepEqual(fd.prices.map(p=>[p.book,p.odds]),table.prices.map(p=>[p.book,p.odds]));
  assert.notEqual(fd.prices[0].ev,table.prices[0].ev);
  assert.notEqual(P.recommendedKelly(fd.prices[0],.25),P.recommendedKelly(table.prices[0],.25));
  const under=leg({game:'nyr @ nj',team:'nyr',player:'bravo',under:true});
  assert.equal(P.referenceProbability([legs[0],under],'fd',NOW,mult),mult('400/-600',false)*mult('400/-600',true));
});
test('missing, stale or invalid reference prices never fall back to the table probability', () => {
  const first=leg(),second=leg({game:'nyr @ nj',team:'nyr',player:'bravo'});
  delete second.quotes.fd;
  let value=P.calculate([first,second],NOW,'fd',mult);
  assert.equal(value.probability,null);assert.equal(value.fairOdds,null);
  assert.ok(value.prices.length);assert.equal(value.prices[0].ev,null);
  assert.equal(P.recommendedKelly(value.prices[0],.25),null);
  second.quotes.fd={...first.quotes.fd,updated:NOW-P.MAX_AGE-1};
  assert.equal(P.referenceProbability([first,second],'fd',NOW,mult),null);
  second.quotes.fd={...first.quotes.fd,market:'400/invalid'};
  assert.equal(P.referenceProbability([first,second],'fd',NOW,mult),null);
  assert.equal(P.referenceProbability([first,leg({game:'nyr @ nj',team:'nyr',circa_blurred:true,bookOdds:{fd:'200/-300',circa:'400/-600'}})],'circa',NOW,mult),null);
});
test('saved references preserve raw pairs and do not apply exchange fees to fair value', () => {
  const ctx={...context,fees:{kal:()=> '180/-275'}};
  const legs=[leg({bookOdds:{kal:'200/-250'}},ctx),leg({game:'nyr @ nj',team:'nyr',bookOdds:{kal:'200/-250'}},ctx)];
  const restored=P.restore(JSON.parse(JSON.stringify(legs)));
  assert.equal(restored[0].quotes.kal.market,'200/-250');
  assert.equal(restored[0].quotes.kal.odds,180);
  assert.equal(P.calculate(restored,NOW,'kal',mult).probability,mult('200/-250',false)**2);
  delete legs[0].quotes.kal.market;
  const legacy=P.restore(legs);
  assert.equal(legacy[0].quotes.kal.market,null);
  assert.equal(P.calculate(legacy,NOW,'kal',mult).probability,null);
  assert.equal(P.calculate(legacy,NOW).probability,.0625);
});
test('one-sided reference odds use the supplied site devig only for a quoted side', () => {
  const legs=[leg({bookOdds:{fd:'400'}}),leg({game:'nyr @ nj',team:'nyr',bookOdds:{fd:'400'}})];
  const seen=[];
  assert.equal(P.referenceProbability(legs,'fd',NOW,(market,under)=>{seen.push([market,under]);return .17;}),.17**2);
  assert.deepEqual(seen,[['400',false],['400',false]]);
  legs[1].under=true;
  assert.equal(P.referenceProbability(legs,'fd',NOW,()=>.83),null);
});
test('same-game enforcement crosses players, markets, sides, pages and home/away order', () => {
  const first = leg();
  for (const changes of [{player:'bravo'}, {prop:'sog',handicap:2.5}, {under:true}, {game:'bos @ tor',team:'bos'}, {prop:'spread',player:'',handicap:-1.5}]) {
    const next = leg(changes, {...context,page:'main'});
    assert.match(P.selectionError([first], next, NOW), /One pick per game/);
    assert.equal(P.calculate([first,next], NOW).prices.length, 0);
  }
});
test('separates sports/dates and known doubleheader games, conservatively handles missing game number', () => {
  assert.equal(P.sameGame(leg().game, leg({sport:'nba'}).game), false);
  assert.equal(P.sameGame(leg().game, leg({dt:'2026-12-12',start:'2026-12-12T23:00:00Z'}).game), false);
  const one = leg({game:'tor-gm1 @ bos-gm1'}), two = leg({game:'tor-gm2 @ bos-gm2'});
  assert.equal(P.sameGame(one.game,two.game),false);
  assert.equal(P.sameGame(one.game,leg().game),true);
});
test('requires an explicit under quote and applies fees to the chosen side once', () => {
  const value = leg({under:true,bookOdds:{fd:'400',kal:'200/-250'}}, {...context,fees:{kal: () => '180/-275'}});
  assert.equal(value.quotes.fd, undefined);
  assert.equal(value.quotes.kal.odds,-275);
  assert.equal(value.quotes.kal.raw,-250);
  const restored = P.restore(JSON.parse(JSON.stringify([value])))[0];
  assert.equal(restored.quotes.kal.odds,-275);
  assert.equal(restored.quotes.kal.fee,true);
});
test('missing or expired prices cannot become an executable-looking total', () => {
  const first = leg(), second = leg({player:'bravo',game:'nyr @ nj',team:'nyr',bookOdds:{fd:'300/-450'}});
  assert.deepEqual(P.calculate([first,second],NOW).prices.map(p=>p.book),['fd']);
  second.quotes.fd.updated = NOW - P.MAX_AGE - 1;
  assert.equal(P.calculate([first,second],NOW).prices.length,0);
  second.quotes.fd.updated = null;
  assert.equal(P.calculate([first,second],NOW).prices.length,0);
  second.quotes.fd.updated = NOW + 120000;
  assert.equal(P.calculate([first,second],NOW).prices.length,0);
});
test('blocks hidden selections, hidden Circa quotes, invalid odds and unknown games', () => {
  assert.equal(leg({blurred:true}),null);
  assert.equal(leg({game:'unknown'}),null);
  assert.equal(leg({dt:null,start:null}),null);
  assert.equal(leg({bookOdds:{fd:'',dk:'0',pn:'-90',mgm:'NaN'}}),null);
  assert.equal(leg({circa_blurred:true,bookOdds:{circa:'200/-300',fd:'150/-200'}}).quotes.circa,undefined);
  for (const value of ['',0,99,-99,Infinity,null,{},'120x']) assert.equal(P.decimal(value),null);
});
test('withholds fair odds and EV if any leg has no fair probability', () => {
  const value = P.calculate([leg(),leg({game:'nyr @ nj',team:'nyr',implied:'',fairVal:''})],NOW);
  assert.equal(value.fairOdds,null);
  assert.equal(value.prices[0].ev,null);
  assert.equal(leg({implied:'',fairVal:300}).probability,.25);
});
test('blocks started games and removed picks even if snapshots have prices', () => {
  const first = leg(), started = leg({game:'nyr @ nj',team:'nyr',start:'2026-12-11T17:00:00Z'});
  assert.match(P.selectionError([first],started,NOW),/started/);
  assert.equal(P.calculate([first,started],NOW).prices.length,0);
  started.game.start='2026-12-11T23:00:00Z'; started.missing=true;
  assert.equal(P.calculate([first,started],NOW).prices.length,0);
});
test('limits leg count, rejects duplicate selections and revalidates saved snapshots', () => {
  const first=leg();
  assert.match(P.selectionError([first],first,NOW),/already selected/);
  const legs=Array.from({length:8},(_,i)=>leg({game:`team${i} @ other${i}`,team:`team${i}`,player:`pick${i}`}));
  assert.match(P.selectionError(legs,first,NOW),/up to 8/);
  assert.deepEqual(P.restore(null),[]);
  assert.deepEqual(P.restore([{},null,{game:{},quotes:{}}]),[]);
  assert.equal(P.restore([first,first,leg({player:'same game'})]).length,1);
  assert.equal(P.calculate([first],NOW).prices.length,0);
  assert.equal(P.calculate([...legs,first],NOW).prices.length,0);
});
