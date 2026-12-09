import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import vm from 'node:vm';
import { referenceBookCode, referenceSpec, normalizeEVArgs, referenceProbability, searchPositiveEV } from './assistant-odds.mjs';
import { createAssistantTools } from './assistant-tools.mjs';
import { createAssistantDataService } from './assistant-data.mjs';

const NOW=Date.parse('2026-12-09T17:00:00Z'), iso=ms=>new Date(ms).toISOString();
const args={sport:'nhl',prop:'atgs',reference_book:'circa+pn+espn',side:'over',method:'worst',betting_book:'fd',limit:15,minimum_ev:0};
const baseRow={player:'Test player',game:'away @ home',prop:'atgs',handicap:.5,dt:'2026-12-09',
  bookOdds:{circa:'200/-250',pn:'220/-280',espn:'210',fd:'350/120'}};
function feed(rows=[baseRow]) {
  return {data:structuredClone(rows),times:{[baseRow.game]:iso(NOW+3600000)},
    updated:Object.fromEntries(['circa','pn','espn','fd','new_book'].map(book=>[book,iso(NOW-60000)]))};
}
const source=await readFile(new URL('../shared.js',import.meta.url),'utf8');
function siteProbability(quotes,under,method,books,weights) {
  const context=vm.createContext({METHOD:method,PAGE:'atgs',DEVIG:books.join('+'),DEVIG_EXCLUDED:[],quotes,under,weights});
  vm.runInContext(source.slice(source.indexOf('function inverseNormalCDF('),source.indexOf('function getKelly2(')),context);
  vm.runInContext(source.slice(source.indexOf('function averageDevigs('),source.indexOf('function applyProfitBoost(')),context);
  return vm.runInContext('averageDevigs(quotes,"fd",under,weights)',context);
}

test('arbitrary published books, aliases and saved blends normalize without a whitelist',()=>{
  assert.equal(referenceBookCode('new_book'),'new_book');
  assert.equal(referenceBookCode('theScore BET'),'espn');
  assert.deepEqual(referenceSpec({reference_book:'only+Circa+Pinnacle+ESPN BET;2+2+1'}).weights,[2,2,1]);
  assert.equal(normalizeEVArgs({...args,reference_book:'circa+Pinnacle+theScore'}).reference_book,'circa+pn+espn');
  for(const input of [
    {reference_book:'circa+circa'}, {reference_book:'pn+Pinnacle'}, {reference_book:'__proto__'},
    {reference_book:'circa++pn'}, {reference_book:'best'}, {reference_book:'bad/key'},
    {reference_book:'circa+pn',reference_weights:[1]}, {reference_book:'circa+pn',reference_weights:[0,0]},
    {reference_book:'circa+pn',reference_weights:[1,Infinity]}, {reference_book:'circa+pn',reference_weights:[1,-1]},
    {reference_book:'circa+pn;1+1',reference_weights:[1,1]}, {reference_book:'circa+pn;1+'}
  ]) assert.throws(()=>referenceSpec(input),input.reference_book);
  const input=feed([{...baseRow,bookOdds:{new_book:'200/-250',fd:'350'}}]);
  assert.equal(searchPositiveEV(input,{...args,reference_book:'new_book'},NOW).rows[0].reference_book,'new_book');
  const absent=searchPositiveEV(input,{...args,reference_book:'unpublished'},NOW);
  assert.equal(absent.total_matches,0);
  assert.ok(absent.available_reference_books.new_book);
});

test('weighted paired and one-sided probabilities match website math for every method and side',()=>{
  for(const method of ['worst','power','mult','add','probit']) for(const under of [false,true]) {
    for(const espn of ['210','1500','-200','210/-275']) {
      const input=feed([{...baseRow,under,bookOdds:{...baseRow.bookOdds,espn}}]);
      const before=JSON.stringify(input),weights={circa:2,pn:3,espn:1};
      const expected=siteProbability(input.data[0].bookOdds,under,method,Object.keys(weights),weights);
      const result=searchPositiveEV(input,{...args,side:under?'under':'over',method,reference_weights:[2,3,1]},NOW).rows[0];
      assert.ok(result,`${method} ${under} ${espn}`);
      assert.equal(result.fair_probability_percent,Math.round(expected*10000)/100);
      const d=under?2.2:4.5;
      assert.equal(result.ev_percent,Math.round((expected*d-1)*10000)/100);
      assert.equal(result.reference_details.length,3);
      assert.equal(JSON.stringify(input),before);
      const detail=result.reference_details.find(item=>item.book==='espn');
      assert.equal(detail.raw_prices_over_under,espn);
      assert.equal(detail.basis,espn.includes('/')?'paired_prices':under?'site_complement_of_raw_over':'site_estimated_opposite');
      if(!under&&!espn.includes('/')) assert.ok(detail.estimated_opposite_odds);
    }
  }
});

test('missing and stale references are reported; all mode never silently changes a requested blend',()=>{
  const input=feed(); input.updated.pn=iso(NOW-11*60000);
  let report=searchPositiveEV(input,args,NOW), result=report.rows[0];
  assert.deepEqual(result.reference_details.map(item=>item.book),['circa','espn']);
  assert.deepEqual(result.reference_details.map(item=>item.normalized_weight),[.5,.5]);
  assert.deepEqual(result.excluded_references,[{book:'pn',reason:'stale_or_undated_reference'}]);
  assert.equal(searchPositiveEV(input,{...args,reference_policy:'all'},NOW).skipped.incomplete_reference_blend,1);
  report=searchPositiveEV(input,{...args,reference_policy:'all',reference_weights:[1,0,1]},NOW);
  assert.equal(report.total_matches,1);
  assert.equal(report.rows[0].excluded_references.length,0);
  input.updated.pn=iso(NOW-60000); input.data[0].circa_blurred=true;
  result=searchPositiveEV(input,args,NOW).rows[0];
  assert.ok(!result.reference_details.some(item=>item.book==='circa'));
  assert.equal(result.excluded_references[0].reason,'restricted_quote');
  input.data[0].blurred=true; assert.equal(searchPositiveEV(input,args,NOW).total_matches,0);
});

test('site estimates never become executable under prices; strict mode retains paired-only behavior',()=>{
  const input=feed();
  assert.equal(searchPositiveEV(input,{...args,reference_book:'espn'},NOW).rows[0].reference_details[0].basis,'site_estimated_opposite');
  assert.equal(searchPositiveEV(input,{...args,reference_book:'espn',one_sided:'exclude'},NOW).skipped.missing_or_invalid_two_sided_reference,1);
  const strict=searchPositiveEV(input,{...args,one_sided:'exclude'},NOW).rows[0];
  assert.deepEqual(strict.reference_details.map(item=>item.book),['circa','pn']);
  input.data[0].under=true; input.data[0].bookOdds.fd='350';
  assert.equal(searchPositiveEV(input,{...args,side:'under'},NOW).total_matches,0);
  for(const quote of ['210/bad','210/','/120','200/120/300','invalid','0',''])
    assert.equal(referenceProbability(quote),null,quote);
});

test('explicit blend overlap matches the site and is labeled; single-book self comparisons remain excluded',()=>{
  const input=feed([{...baseRow,bookOdds:{circa:'200/-250',fd:'350/-450'}}]);
  const result=searchPositiveEV(input,{...args,reference_book:'circa+fd'},NOW).rows[0];
  assert.equal(result.betting_book_in_reference,true);
  const expected=siteProbability(input.data[0].bookOdds,false,'worst',['circa','fd'],{circa:1,fd:1});
  assert.equal(result.fair_probability_percent,Math.round(expected*10000)/100);
  assert.equal(searchPositiveEV(input,{...args,reference_book:'fd'},NOW).total_matches,0);
});

test('MCP discovers real bookOdds keys and accepts blends in direct and shared-service execution paths',async()=>{
  const input=feed([{...baseRow,bookOdds:{...baseRow.bookOdds,new_book:'200/-250'}}]);
  for(const shared of [false,true]) {
    const tools=await createAssistantTools({tier:'sharp',site:'http://localhost:3000',now:()=>NOW,readOdds:async()=>input,
      ...(shared?{queryPositiveEV:async args=>searchPositiveEV(input,args,NOW)}:{})});
    try {
      const discovery=await tools.call('get_available_markets',{sport:'nhl'});
      assert.equal(discovery.reference_books.new_book,'new_book');
      assert.ok(discovery.reference_books_by_market.atgs.includes('espn'));
      const result=await tools.call('search_positive_ev',{...args,reference_book:'circa+pn+ESPN BET;2+2+1'});
      assert.equal(result.isError,undefined); assert.equal(result.rows.length,1);
      assert.equal(new URL(result.source.url).searchParams.get('weight'),'2-2-1');
      assert.equal(result.source.label,'NHL ATGS vs Circa + Pinnacle + ESPN BET');
      const tiny=await tools.call('search_positive_ev',{...args,reference_weights:[.0000001,2,1]});
      assert.equal(new URL(tiny.source.url).searchParams.get('weight'),'0.0000001-2-1');
      const invalid=await tools.call('search_positive_ev',{...args,reference_weights:[1]});
      assert.equal(invalid.isError,true);
      assert.match(invalid.result[0].text,/weight per reference/);
    } finally {await tools.close();}
  }
});

test('large blend pages stay bounded and paginate without losing selections',async()=>{
  const books=Array.from({length:24},(_,i)=>`reference_${i}`), quotes=Object.fromEntries(books.map(b=>[b,'200/-250']));
  const input=feed(Array.from({length:20},(_,i)=>({...baseRow,player:`Player ${String(i).padStart(2,'0')}`,bookOdds:{...quotes,fd:'350'}})));
  for(const book of books) input.updated[book]=iso(NOW-60000);
  let offset=0; const names=[];
  do {
    const result=searchPositiveEV(input,{...args,reference_book:books.join('+'),offset},NOW);
    assert.ok(Buffer.byteLength(JSON.stringify(result))<19000);
    assert.equal(result.total_matches,20);
    names.push(...result.rows.map(row=>row.player)); offset=result.next_offset;
  } while(offset!==null);
  assert.equal(new Set(names).size,20); assert.equal(names.length,20);
  const tools=await createAssistantTools({tier:'sharp',now:()=>NOW,readOdds:async()=>input});
  try {
    const result=await tools.call('search_positive_ev',{...args,reference_book:books.join('+')});
    assert.equal(result.isError,undefined); assert.ok(result.rows.length); assert.ok(result.next_offset);
    assert.ok(Buffer.byteLength(JSON.stringify(result))<20000);
  } finally {await tools.close();}
});

test('cached blends key weights/policies, refresh all component ages, and expire at the oldest quote boundary',async()=>{
  let clock=NOW; const input=feed(); input.updated.pn=iso(NOW-9*60000);
  const buffer=gzipSync(JSON.stringify(input));
  const service=createAssistantDataService({getEV:async()=>buffer,getSnapshotMetadata:()=>({dataset:'atgs',version:iso(NOW)}),now:()=>clock});
  const access={tier:'sharp'}, first=await service.positiveEV(args,access);
  const alias=await service.positiveEV({...args,reference_book:'Circa+Pinnacle+theScore'},access);
  assert.deepEqual(first,alias); assert.equal(service.stats().ev_calculations,1);
  const weights=await service.positiveEV({...args,reference_weights:[2,2,1]},access);
  assert.notEqual(weights.rows[0].ev_percent,first.rows[0].ev_percent);
  await service.positiveEV({...args,one_sided:'exclude'},access);
  assert.equal(service.stats().ev_calculations,3);
  clock+=10000; const aged=await service.positiveEV(args,access);
  assert.equal(aged.rows[0].reference_details.find(item=>item.book==='pn').age_minutes,9.2);
  assert.equal(aged.rows[0].reference_age_minutes,9.2);
  assert.equal(service.stats().ev_calculations,3);
  clock=NOW+60001; const expired=await service.positiveEV(args,access);
  assert.ok(!expired.rows[0].reference_details.some(item=>item.book==='pn'));
  assert.equal(service.stats().ev_calculations,4);
  assert.equal((await service.positiveEV({...args,reference_policy:'all'},access)).total_matches,0);
  assert.ok(Object.hasOwn(first.source_updates,'espn'));
});
