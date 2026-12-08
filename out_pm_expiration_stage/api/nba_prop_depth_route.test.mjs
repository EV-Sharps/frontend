import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {readFileSync} from 'node:fs';
import {registerNBAPropDepthRoute} from './nba_prop_depth_route.mjs';

const NOW=Date.parse('2026-10-28T18:00:00Z'), START='2026-10-28T23:00:00Z';
const QUERY={book:'nv',game:'bos @ ny',player:'jayson tatum',prop:'pts',line:'24.5',start:START};
function entry(book='nv', prop='pts', player='jayson tatum', line='24.5') {
  return {schema_version:1,market_id:`${book}-${player}-${prop}-${line}`,event_id:'event',prop,player,line,
    updated:'2026-10-28T17:59:00Z',expires_at:'2026-10-28T18:04:00Z',starts_at:START,
    sides:['over','under'].map((side,index)=>({side,label:side,outcome_id:side,truncated:false,
      orders:[{probability:'0.4',odds:150,stake_usd:'40',opposite_odds:-150,opposite_stake_usd:'60',payout_usd:'100',
        contracts:book==='nv'?10000:100}]}))};
}
function report(){return {schemaVersion:1,sport:'nba',times:{[QUERY.game]:START},data:Object.fromEntries(['nv','kal','px'].map(book=>[book,
  {[QUERY.game]:Object.fromEntries(['pts','reb','ast','3ptm','dd'].map(prop=>[prop,Object.fromEntries(['jayson tatum','jaylen brown'].map(player=>[player,
    Object.fromEntries((prop==='dd'?['0.5']:['24.5','25.5']).map(line=>[line,entry(book,prop,player,line)]))]))]))}]))};}
const encode=x=>gzipSync(JSON.stringify(x));
function setup(options={}){
  let handler, data=encode(report()),clock=NOW,tier='sharp'; const calls=[];
  registerNBAPropDepthRoute({get(path,fn){assert.equal(path,'/api/nba-prop-depth');handler=fn;}},{
    getTier:async()=>tier,getEV:async args=>{calls.push(args);return data;},
    getSnapshotMetadata:()=>({dataset:'nba_props_depth'}),now:()=>clock,...options});
  return {calls,set:value=>{data=Buffer.isBuffer(value)?value:encode(value);},tier:value=>{tier=value;},clock:value=>{clock=value;},
    async run(query=QUERY,headers={authorization:'Bearer fixture'}){
      const res={statusCode:200,headers:{},set(k,v){this.headers[k]=v;return this;},status(v){this.statusCode=v;return this;},json(v){this.body=v;return this;}};
      await handler({query,headers},res);return res;
    }};
}
function changed(change){const data=report();change(data.data.nv[QUERY.game].pts[QUERY.player]['24.5'],data);return data;}

test('returns exact player/prop/line/book only and preserves numeric precision',async()=>{
  const s=setup(),res=await s.run();assert.equal(res.statusCode,200);
  assert.deepEqual(res.body,{schemaVersion:1,sport:'nba',...QUERY,entry:entry()});
  assert.equal(res.headers['Cache-Control'],'private, no-store');assert.deepEqual(s.calls,[{props:'nba_props_depth'}]);
  assert.ok(!JSON.stringify(res.body).includes('jaylen'));
  for(const book of ['nv','kal','px']) for(const prop of ['pts','reb','ast','3ptm']) assert.equal((await s.run({...QUERY,book,prop})).statusCode,200);
});
test('Sharp-only, with DEV override, no trial/free fallback or cached authorization bypass',async()=>{
  const s=setup();assert.equal((await s.run()).statusCode,200);assert.equal((await s.run(QUERY,{})).statusCode,401);
  for(const tier of ['free','analyst',undefined]){s.tier(tier);assert.equal((await s.run()).statusCode,403);}
  assert.equal(s.calls.length,1);
  assert.equal((await setup({dev:true}).run(QUERY,{})).statusCode,200);
  assert.equal((await setup({trial:true}).run(QUERY,{})).statusCode,401);
});

test('double-double depth returns both binary outcomes for every supported exchange',async()=>{
  const s=setup();
  for(const book of ['nv','kal','px']) {
    const res=await s.run({...QUERY,book,prop:'dd',line:'0.500'});
    assert.equal(res.statusCode,200);
    assert.equal(res.body.prop,'dd');assert.equal(res.body.line,'0.5');
    assert.deepEqual(res.body.entry.sides.map(side=>side.side),['over','under']);
    assert.equal(res.body.entry.sides[0].orders[0].stake_usd,'40');
    assert.equal(res.body.entry.sides[1].orders[0].opposite_stake_usd,'60');
  }
  for(const line of ['1.5','24.5','0','1']) {
    const invalid=setup();
    assert.equal((await invalid.run({...QUERY,prop:'dd',line})).statusCode,400);
    assert.equal(invalid.calls.length,0);
  }
});

test('double-double snapshot cannot contain another threshold or borrow a points entry',async()=>{
  for(const mutate of [
    data=>{data.data.nv[QUERY.game].dd[QUERY.player]['1.5']=entry('nv','dd',QUERY.player,'1.5');},
    data=>{data.data.nv[QUERY.game].dd[QUERY.player]['0.5'].prop='pts';},
  ]) {
    const s=setup(),data=report();mutate(data);s.set(data);
    assert.equal((await s.run({...QUERY,prop:'dd',line:'0.5'})).statusCode,503);
  }
});
test('invalid queries are rejected before storage',async()=>{
  for(const change of [{book:'fd'},{book:['nv']},{game:'../../x'},{game:'bos @ bos'},{player:[]},{player:'../secrets'},
    {player:'__proto__'},{player:'constructor'},{player:'Jayson Tatum'},{prop:'pts+reb+ast'},{prop:'atgs'},
    {line:'24'},{line:'-0.5'},{line:'200.5'},{line:'1e1'},{line:24.5},{start:'2026-10-28'}]){
    const s=setup();assert.equal((await s.run({...QUERY,...change})).statusCode,400,JSON.stringify(change));assert.equal(s.calls.length,0);
  }
});
test('canonical half line and exact identity prevent other players, props and alternates leaking',async()=>{
  const s=setup();assert.equal((await s.run({...QUERY,line:'24.500'})).body.line,'24.5');
  assert.equal((await s.run({...QUERY,player:'jaylen brown'})).body.entry.player,'jaylen brown');
  for(const change of [{player:'derrick white'},{line:'23.5'},{game:'ny @ bos'},{start:'2026-10-28T23:01:00Z'}])assert.equal((await s.run({...QUERY,...change})).statusCode,404);
});
test('metadata prevents wrong or free snapshots, malformed/bounded containers fail closed',async()=>{
  for(const dataset of ['nba','nba_props_depth_free','nhl_main_depth',undefined])assert.equal((await setup({getSnapshotMetadata:()=>({dataset})}).run()).statusCode,503);
  for(const data of [[],{...report(),sport:'nhl'},{...report(),data:{nv:[]}},
    changed((e,d)=>{d.data.nv[QUERY.game].pts=JSON.parse('{"__proto__":{}}');}),Buffer.from('bad')]){
    const s=setup();s.set(data);assert.equal((await s.run()).statusCode,503);
  }
  const s=setup();s.set(Buffer.alloc(16*1024*1024+1));assert.equal((await s.run()).statusCode,503);
});
test('freshness, expected kickoff and source kickoff bound cached depth',async()=>{
  for(const change of [{updated:'2026-10-28T18:00:01Z'},{updated:'2026-10-28T17:44:59Z'},
    {expires_at:'2026-10-28T18:04:01Z'},{expires_at:'2026-10-28T18:00:00Z'},{starts_at:'2026-10-28T23:20:01Z'}]){
    const s=setup();s.set(changed(e=>Object.assign(e,change)));assert.equal((await s.run()).statusCode,404,JSON.stringify(change));
  }
  const s=setup();s.set(changed(e=>{e.starts_at='2026-10-28T23:07:00Z';}));assert.equal((await s.run()).statusCode,200);
  s.clock(Date.parse('2026-10-28T18:04:00Z'));assert.equal((await s.run()).statusCode,404);
  s.clock(Date.parse(START));assert.equal((await s.run()).statusCode,404);
});
test('same Eastern day is required even for small source time offsets',async()=>{
  const s=setup(),start='2026-10-29T03:59:00Z';s.set(changed((e,d)=>{e.starts_at='2026-10-29T04:01:00Z';d.times[QUERY.game]=start;}));
  assert.equal((await s.run({...QUERY,start})).statusCode,404);
});
test('malformed orders and mismatched entry identity never escape or poison valid alternates',async()=>{
  for(const change of [e=>{e.player='jaylen brown';},e=>{e.line='25.5';},e=>{e.prop='ast';},e=>{e.schema_version='1';},
    e=>{e.sides[0].side='away';},e=>{e.sides[1].side='over';},e=>{e.sides[0].orders[0].probability='Infinity';},
    e=>{e.sides[0].orders[0].stake_usd='50';},e=>{e.sides[0].orders[0].contracts=100;},
    e=>{e.sides[0].orders=Array(21).fill(e.sides[0].orders[0]);}]){
    const s=setup();s.set(changed(change));assert.equal((await s.run()).statusCode,503);assert.equal((await s.run({...QUERY,line:'25.5'})).statusCode,200);
  }
});
test('empty books and replaced snapshots cannot return prior cached orders',async()=>{
  const s=setup();assert.equal((await s.run()).statusCode,200);
  s.set(changed(e=>e.sides.forEach(side=>{side.orders=[];})));assert.equal((await s.run()).statusCode,404);
  s.set({...report(),data:{}});assert.equal((await s.run()).statusCode,404);
});
test('Kalshi fractional contracts retain precise stakes instead of rejecting the book',async()=>{
  const s=setup(),data=report(),order=data.data.kal[QUERY.game].pts[QUERY.player]['24.5'].sides[0].orders[0];
  Object.assign(order,{contracts:'12.5',payout_usd:'12.5',stake_usd:'5',opposite_stake_usd:'7.5'});
  s.set(data);const res=await s.run({...QUERY,book:'kal'});assert.equal(res.statusCode,200);
  assert.equal(res.body.entry.sides[0].orders[0].contracts,'12.5');
});
test('internal errors are redacted and only allowlisted fields are emitted',async()=>{
  const s=setup();s.set(changed(e=>{e.secret='PRIVATE';e.sides[0].orders[0].secret='PRIVATE';}));assert.ok(!JSON.stringify((await s.run()).body).includes('PRIVATE'));
  const bad=setup({getEV:async()=>{throw Error('PRIVATE');}});const res=await bad.run();assert.equal(res.statusCode,503);assert.ok(!JSON.stringify(res.body).includes('PRIVATE'));
});
test('API wiring uses NBA Sharp+DEV policy and five-second cache metadata refresh',()=>{
  const api=readFileSync(new URL('./api.js',import.meta.url),'utf8');
  assert.match(api,/registerNBAPropDepthRoute\(app,\s*\{[^}]*dev:\s*DEV[^}]*sharpTier:\s*TIER.SHARP/);
  assert.doesNotMatch(api,/registerNBAPropDepthRoute\(app,\s*\{[^}]*trial:/);
  assert.ok(readFileSync(new URL('./cache.js',import.meta.url),'utf8').includes("'nba_props_depth'"));
});

test('every NBA exchange serves fourteen-minute books and removes them at original expiry', async () => {
  for (const book of ['nv','kal','px']) {
    const s=setup(), payload=report(), expires='2026-10-28T18:01:00Z';
    Object.assign(payload.data[book][QUERY.game].pts[QUERY.player]['24.5'],{updated:'2026-10-28T17:46:00Z',expires_at:expires});
    s.set(payload);assert.equal((await s.run({...QUERY,book})).statusCode,200);
    s.clock(Date.parse(expires));assert.equal((await s.run({...QUERY,book})).statusCode,404);
  }
});
