import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { compactDue, rowDueFields } from './assistant-due.mjs';
import { createSnapshotReader } from './assistant-cache.mjs';
import { createAssistantDataService } from './assistant-data.mjs';
import { createAssistantTools } from './assistant-tools.mjs';
import { searchPositiveEV } from './assistant-odds.mjs';

const NOW=Date.parse('2026-12-09T17:00:00Z'), iso=ms=>new Date(ms).toISOString();
const goal={lastGoalDt:'2026-11-21',g:{streak:2,med:2,avg:2.9,sd:3.82,z_median:0,z:-.24,diff:-.9,btwn:[1,2,3]}};
const homers={lastHRDt:'2026-08-08-56',pa:{streak:178,med:20,avg:29.2,sd:30.43,z_median:5.19,z:4.89,diff:148.8,btwn:[20,40]},
  bbe:{streak:147,med:15,avg:21.9,sd:23.04,z_median:5.73,z:5.43,diff:125.1,btwn:[15,30]},close:10,close3:0,close5:0,close7:0};
const baseRow={player:'Test player',game:'away @ home',prop:'atgs',handicap:.5,dt:'2026-12-09',
  hitRates:{L10:{w:7,t:10,p:70}},bookOdds:{circa:'200/-250',fd:'300/120'}};
const args={sport:'nhl',prop:'atgs',reference_book:'circa',betting_book:'fd',method:'mult',side:'either',minimum_ev:0,limit:15};
const feed=rows=>({data:structuredClone(rows),times:{[baseRow.game]:iso(NOW+3600000)},
  updated:{circa:iso(NOW-60000),fd:iso(NOW-60000)}});
function serviceFor(payload,dataset) {
  const buffer=gzipSync(JSON.stringify(payload));
  return createAssistantDataService({getEV:async({props})=>{assert.equal(props,dataset);return buffer;},
    getSnapshotMetadata:()=>({dataset,version:iso(NOW)}),now:()=>NOW});
}

test('NHL displayed Due score preserves zero, negative values, gap context and raw source path',()=>{
  for(const score of [0,-1.75,1.75,'0','-0.24']) {
    const row={...baseRow,due:{...goal,g:{...goal.g,z_median:score}}};
    const result=rowDueFields(row);
    assert.equal(result.due_z_score,Number(score));
    assert.equal(result.due_z_score_source,'due.g.z_median');
    assert.equal(result.due_gap_unit,'games');
    assert.equal(result.due.g.med,2); assert.equal(result.due.g.streak,2);
    assert.equal(result.due.g.z,-.24); assert.equal(result.due.g.sd,3.82);
    assert.equal(result.due.lastGoalDt,goal.lastGoalDt);
    assert.equal(result.due.g.btwn,undefined);
  }
});

test('MLB primary Due score stays PA-based and retains separate BBE/mean context without substitution',()=>{
  const result=rowDueFields({homerLogs:homers});
  assert.equal(result.due_z_score,5.19);
  assert.equal(result.due_z_score_source,'homerLogs.pa.z_median');
  assert.equal(result.due_gap_unit,'plate_appearances');
  assert.equal(result.homerLogs.bbe.z_median,5.73);
  assert.equal(result.homerLogs.pa.z,4.89);
  assert.equal(result.homerLogs.pa.streak,178);
  assert.equal(result.homerLogs.close3,0);
  assert.equal(result.homerLogs.lastHRDt,'2026-08-08-56');
  const missing=structuredClone(homers);delete missing.pa.z_median;
  assert.equal(rowDueFields({homerLogs:missing}).due_z_score,null);
  delete missing.pa;
  assert.equal(rowDueFields({homerLogs:missing}).due_z_score,null);
  assert.equal(rowDueFields({homerLogs:missing}).homerLogs.bbe.z_median,5.73);
});

test('missing and invalid scores stay null; under rows retain the original event-gap sign',()=>{
  for(const value of [undefined,null,'',' ',true,false,NaN,Infinity,[],{},'bad']) {
    const result=rowDueFields({due:{g:{z_median:value,z:2}}});
    assert.equal(result.due_z_score,null);
    assert.equal(result.due.g.z,2);
  }
  for(const row of [{},{due:null},{due:[]},{due:{g:[]}},{homerLogs:{}}])
    assert.equal(rowDueFields(row).due_z_score,null);
  const value={...baseRow,due:{g:{z_median:1.75,streak:9,med:2,sd:4}}};
  const original=JSON.stringify(value);
  assert.deepEqual(rowDueFields({...value,under:true}),rowDueFields(value));
  assert.equal(rowDueFields({...value,under:true}).due_z_score,1.75);
  assert.equal(JSON.stringify(value),original);
});

test('gzip snapshot compaction keeps Due scalars alongside hit rates while bounding retained history',async()=>{
  const row={...baseRow,due:structuredClone(goal),homerLogs:structuredClone(homers),
    oddsChart:{history:'x'.repeat(100000)},logs:Array(10000).fill(1)};
  row.due.g.btwn=Array(20000).fill(3);row.homerLogs.pa.btwn=Array(20000).fill(22);
  const payload=feed([row]),buffer=gzipSync(JSON.stringify(payload));
  const reader=createSnapshotReader({getEV:async()=>buffer,getSnapshotMetadata:()=>({dataset:'atgs',version:iso(NOW)}),maxBytes:20000});
  const read={expected:'atgs',request:{props:'atgs'},kind:'odds'};
  const snapshot=await reader.read(read),compact=snapshot.data[0];
  assert.equal(compact.due.g.z_median,0);assert.equal(compact.homerLogs.pa.z_median,5.19);
  assert.equal(compact.hitRates.L10.p,70);
  assert.equal(compact.due.g.btwn,undefined);assert.equal(compact.homerLogs.bbe.btwn,undefined);
  assert.equal(compact.oddsChart,undefined);assert.equal(compact.logs,undefined);
  assert.ok(JSON.stringify(compact).length<2000);
  assert.equal(await reader.read(read),snapshot);assert.equal(reader.stats().decodes,1);
  assert.equal(row.due.g.btwn.length,20000);
  assert.deepEqual(compactDue(compact),compactDue(row));
});

test('prop search, details and EV expose the same published Due through direct and cached MCP paths',async()=>{
  for(const [sport,prop,dataset,extra,score,unit] of [
    ['nhl','atgs','atgs',{due:goal},0,'games'],
    ['mlb','hr','dingers',{homerLogs:homers},5.19,'plate_appearances'],
  ]) for(const cached of [false,true]) {
    const payload=feed([{...baseRow,prop,...extra}]),service=serviceFor(payload,dataset);
    const tools=await createAssistantTools({tier:'sharp',now:()=>NOW,
      readOdds:cached?options=>service.readOdds(options):async()=>payload,
      ...(cached?{queryPositiveEV:options=>service.positiveEV(options,{tier:'sharp'})}:{})});
    try {
      const search=await tools.call('search_props',{sport,prop});
      const details=await tools.call('get_prop_details',{sport,prop,player:'Test player'});
      const ev=await tools.call('search_positive_ev',{...args,sport,prop});
      for(const result of [search,details,ev]) {
        assert.equal(result.isError,undefined);
        assert.equal(result.rows[0].due_z_score,score);
        assert.equal(result.rows[0].due_gap_unit,unit);
      }
      assert.equal(search.rows[0].hit_rate_percent,70);
      assert.equal(details.rows[0].hit_rates.L10.sample,10);
      assert.equal(details.rows[0].hit_rates.L10.percent,70);
      assert.equal(ev.rows[0].ev_percent,searchPositiveEV(feed([{...baseRow,prop}]),{...args,sport,prop},NOW).rows[0].ev_percent);
      if(cached) assert.equal(service.stats().snapshots.decodes,1);
      const terms=await tools.call('explain_site_terms',{});
      assert.match(terms.due,/not a win probability/);
    } finally {await tools.close();}
  }
});

test('Due is descriptive output: missing values do not drop rows and values do not change EV or ranking',()=>{
  const rows=[{...baseRow,player:'A'},{...baseRow,player:'B',bookOdds:{circa:'200/-250',fd:'400'}}];
  const without=searchPositiveEV(feed(rows),args,NOW);
  const withDue=searchPositiveEV(feed(rows.map((row,index)=>({...row,due:{g:{z_median:index?-4:10}}}))),args,NOW);
  const pricing=report=>report.rows.map(({player,odds,ev_percent,fair_odds,fair_probability_percent})=>
    ({player,odds,ev_percent,fair_odds,fair_probability_percent}));
  assert.deepEqual(pricing(withDue),pricing(without));
  assert.equal(without.rows[0].due_z_score,null);
  assert.equal(withDue.rows[0].due_z_score,-4);
  assert.equal(searchPositiveEV(feed([{...rows[0],blurred:true,due:goal}]),args,NOW).rows.length,0);
});
