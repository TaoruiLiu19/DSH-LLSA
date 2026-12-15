import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPairFlow,createRowTotals} from './flow.mjs';

const row=(id,group,amount)=>({id,group,amount});
const data=[row('1','A',120),row('2','A',-30),row('3','B',20)];
const invalid={code:'INVALID_ARGUMENT'};

test('apply a batch atomically, recompute old and new groups, never retain external objects',()=>{
  const input=structuredClone(data), t=createRowTotals(input);
  input[0].amount=0;
  assert.deepEqual(t.totals(['C','B','A','B']),[
    {group:'A',total:90,count:2},{group:'B',total:20,count:1},{group:'C',total:0,count:0}]);
  const text=t.brief('net',['B','A']);
  assert.deepEqual(t.apply({upsert:data}),{changedRows:0,affectedGroups:[]});
  assert.equal(text,t.brief('net',['A','B']));
  assert.deepEqual(t.apply({upsert:[row('1','B',20),row('4','B',-5)],remove:['2']}),
    {changedRows:3,affectedGroups:['A','B']});
  const out=t.totals();
  assert.deepEqual(out,[{group:'B',total:35,count:3}]);
  out[0].total=1;
  assert.equal(t.totals()[0].total,35);
});

test('invalid changes cannot commit a partial batch or silently drop a column',()=>{
  const t=createRowTotals(data),before=t.totals();
  for(const change of [{upsert:[data[0],data[0]]},{upsert:[data[0]],remove:['1']},
    {upsert:[row('3','A',1)],remove:['missing']},{remove:['3','3']},{delete:['2']},
    {upsert:[row('5','A',Number.MAX_SAFE_INTEGER)]},{upsert:[row('5','A',0.5)]},
    {upsert:[row('5',' ',2)]},{upsert:[{...data[0],currency:'USD'}]}]){
    assert.throws(()=>t.apply(change),invalid);
    assert.deepEqual(t.totals(),before);
  }
  assert.throws(()=>t.totals('A'),invalid);
  assert.throws(()=>t.brief('  '),invalid);
  assert.deepEqual(t.apply({remove:['3']}),{changedRows:1,affectedGroups:['B']});
});

test('integer sums remain exact even if intermediate sums exceed the safe range',()=>{
  const m=Number.MAX_SAFE_INTEGER;
  const t=createRowTotals([row('a','A',m),row('b','A',m),row('c','A',-m)]);
  assert.equal(t.totals()[0].total,m);
  assert.throws(()=>t.apply({remove:['c']}),invalid);
  assert.equal(t.totals()[0].total,m);
});

const task={summary:'Sum group totals in cents',left:'A net 90',right:'B net 20',structured:'auto'};
function fixture(t){
  const dir=mkdtempDisposableSync(join(tmpdir(),'p0-rows-'));
  const calls=[];
  const flow=createPairFlow({workspace:'p0',home:dir.path,review:async req=>{
    const n=calls.push(req.step??'main');
    if(req.brief.includes('unavailable'))throw Object.assign(new Error('test'),{started:false});
    const ok={decision:'accepted',reason:'verified with given amounts',quote:''};
    const value=req.step==='L'?'90':'20';
    const text=req.step?(req.structured?JSON.stringify({answer:value,check:'check',exceptions:[]}):value):
      JSON.stringify({final:'110',results:{L:ok,R:ok}});
    return {text,usage:{input_tokens:1000,cached_input_tokens:0,output_tokens:130},threadId:'t'+n,turnId:'r'+n};
  }});
  t.after(()=>{flow.close();dir.remove()});
  return {flow,calls};
}
test('automatic format avoids cold schema overhead, preserves explicit requests and fixed vectors',async t=>{
  const {flow,calls}=fixture(t);
  const plan=flow.preview(task);
  assert.equal(plan.format.selected,'text');
  assert(plan.format.text.tokens<plan.format.structured.tokens);
  assert.equal(flow.estimate(task,{requirePair:true}).format.selected,'text');
  assert.equal(flow.preview({...task,count:2}).format.selected,'vector');
  assert.equal(flow.preview({...task,structured:true}).structured,true);
  assert.equal(flow.preview({...task,structured:false}).format,undefined);
  assert.throws(()=>flow.preview({...task,structured:'yes'}),invalid);
  assert.throws(()=>flow.preview(task,{maxTurns:2}),{code:'TURN_LIMIT'});
  await assert.rejects(flow.run(task,{}),invalid);
  assert.equal(calls.length,0);
  await flow.run(task,{expected:plan,maxTurns:3});
  assert.equal(calls.length,3);
  assert.equal((await flow.run(task,{maxTurns:0})).newTurns,0);
});

test('one format comparison preserves the host policy, budget and chosen evidence',async t=>{
  const {flow,calls}=fixture(t);
  for(const [policy,route] of [
    [{maxTurns:3},'native'],[{maxTurns:0},'blocked'],[{maxTurns:2,requirePair:true},'blocked'],
    [{maxTurns:3,requirePair:true},'archive'],[{maxTurns:1,recurring:true},'native']
  ]){
    const p=flow.estimate(task,policy);
    assert.equal(p.cost.route,route);
    assert.equal(p.format[p.format.selected].tokens,p.cost.managed.tokens);
    assert.equal(p.format[p.format.selected].calls,p.plannedTurns);
  }
  assert.equal(calls.length,0);
  await flow.run({...task,structured:true},{maxTurns:3});
  const edit={...task,summary:'edit summary'};
  const p=flow.estimate(edit,{maxTurns:1,requirePair:true});
  assert.equal(p.format.selected,'structured');
  assert.equal(p.cost.route,'archive');
  assert.deepEqual(flow.preview(edit,{maxTurns:1}).reuseRefs,p.reuseRefs);
  assert.throws(()=>flow.preview(edit,{maxTurns:0}),{code:'TURN_LIMIT'});
  assert.equal((await flow.run(edit,{maxTurns:1,expected:p})).newTurns,1);
  assert.equal(calls.length,4);
});
test('auto chooses existing structured proof, invalidates outdated plans and never duplicates a failed turn',async t=>{
  const {flow,calls}=fixture(t);
  const plan=flow.preview(task);
  await flow.run({...task,structured:true},{maxTurns:3});
  await assert.rejects(flow.run(task,{expected:plan,maxTurns:3}),{code:'PLAN_CHANGED'});
  assert.equal((await flow.run(task,{maxTurns:0})).format.selected,'structured');
  const amended={...task,summary:'Subtract totals'};
  const r=await flow.run(amended,{maxTurns:1});
  assert.equal(r.format.selected,'structured');
  assert.equal(r.newTurns,1);
  assert.equal(calls.length,4);
  const fault={...task,left:'unavailable',parallel:false};
  await flow.run({...fault,structured:true},{maxTurns:3});
  const before=calls.length;
  assert.equal((await flow.run(fault,{maxTurns:3})).deliverable,false);
  assert.equal(calls.length,before);
});

test('explicit group boundaries drive the existing verified branch cache',async t=>{
  const table=createRowTotals(data);
  const {flow,calls}=fixture(t);
  const current=()=>({...task,left:table.brief('sum A',['A']),right:table.brief('sum B',['B'])});
  await flow.run(current(),{maxTurns:3});
  table.apply({upsert:[row('external','C',500)]});
  assert.equal((await flow.run(current(),{maxTurns:0})).newTurns,0);
  const old=flow.preview(current());
  table.apply({upsert:[row('1','A',130)]});
  await assert.rejects(flow.run(current(),{expected:old,maxTurns:2}),{code:'PLAN_CHANGED'});
  const update=flow.preview(current());
  assert.deepEqual(update.reusedSteps,['R']);
  await flow.run(current(),{expected:update,maxTurns:2});
  assert.deepEqual(calls.slice(3),['L','main']);
  table.apply({upsert:[row('1','B',130)]});
  assert.equal(flow.preview(current()).plannedTurns,3);
  assert.equal(flow.preview({...current(),shared:'now in dollars'}).plannedTurns,3);
});

function liveFixture(t,hook=()=>{}){
  const tmp=mkdtempDisposableSync(join(tmpdir(),'ll-table-'));
  const table=createRowTotals(data),calls=[];
  const bound={...task,left:table.branch('A',['A']),right:table.branch('B',['B']),parallel:false};
  const flow=createPairFlow({workspace:'live',home:tmp.path,review:async req=>{
    const tag=req.step??'main';
    const n=calls.push(tag);
    const override=await hook(tag,table,req);
    const ok={decision:'accepted',reason:'checked',quote:''};
    const value=req.step==='L'?'90':'20';
    const text=override??(req.step?(req.structured?JSON.stringify({answer:value,check:'verified',exceptions:[]}):value):
      JSON.stringify({results:{L:ok,R:ok},final:'110'}));
    return {text,threadId:'thread-'+n,turnId:'turn-'+n,usage:{input_tokens:400,cached_input_tokens:0,output_tokens:50}};
  }});
  t.after(()=>{flow.close();tmp.remove()});
  return {flow,table,bound,calls};
}

test('reusing one bound input refreshes totals and freezes its group list',async t=>{
  const {flow,table,bound,calls}=liveFixture(t);
  const groups=['A'];
  bound.left=table.branch('A',groups);
  const before=flow.preview(bound);
  groups.push('B');
  table.apply({upsert:[row('3','B',21)]});
  await assert.rejects(flow.run(bound,{expected:before,maxTurns:3}),{code:'PLAN_CHANGED'});
  assert.equal(calls.length,0);
  assert.equal((await flow.run(bound,{maxTurns:3})).deliverable,true);
  table.apply({upsert:[row('3','B',22)]});
  const next=flow.preview(bound);
  assert.deepEqual(next.reusedSteps,['L']);
  assert.equal((await flow.run(bound,{expected:next,maxTurns:2})).newTurns,2);
  assert.deepEqual(calls,['L','R','main','R','main']);
  assert.throws(()=>flow.preview({...bound,left:JSON.parse(JSON.stringify(bound.left))}),invalid);
});

for(const target of ['L','R','main'])test('live input changes during '+target+' setup block that paid submission',async t=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'ll-admission-'));
  const table=createRowTotals(data),submitted=[];
  const bound={...task,left:table.branch('A',['A']),right:table.branch('B',['B']),parallel:false,structured:false};
  const flow=createPairFlow({workspace:'admission',home:tmp.path,review:async(req,opts)=>{
    const tag=req.step??'main';
    if(tag===target)table.apply({upsert:[row('3','B',21)]});
    if(!opts.beforeSubmit())throw Object.assign(new Error('stale'),{
      stage:'stale',reason:'stale',accepted:false,started:false,setupRetryable:false});
    const n=submitted.push(tag);
    return {text:'verified',threadId:'t'+n,turnId:'v'+n,usage:{input_tokens:11,cached_input_tokens:0,output_tokens:2}};
  }});
  t.after(()=>{flow.close();tmp.remove()});
  const got=await flow.run(bound,{maxTurns:3});
  assert.deepEqual(submitted,{L:[],R:['L'],main:['L','R']}[target]);
  assert.equal(got.newTurns,submitted.length);
  assert.equal(got.deliverable,false);
  assert.equal(got.reason,'stale');
  assert.equal(got.mainSetup,undefined);
});

for(const during of ['L','R','main']){
  test('changes during '+during+' stop subsequent work and prevent stale delivery',async t=>{
    const {flow,bound,calls}=liveFixture(t,(tag,table)=>{
      if(tag===during)table.apply({upsert:[row('1','A',125)]});
    });
    const r=await flow.run(bound,{expected:flow.preview(bound),maxTurns:3});
    assert.equal(r.deliverable,false);assert.equal(r.reason,'stale');
    assert.equal(r.final,undefined);
    assert.deepEqual(calls,['L','R','main'].slice(0,{L:1,R:2,main:3}[during]));
    assert.equal(r.newTurns,calls.length);
    assert(r.calls.every(x=>x.usage.input===400));
  });
}
test('edits outside the selected groups leave the running review valid',async t=>{
  const {flow,bound}=liveFixture(t,(tag,table)=>{if(tag==='main')table.apply({upsert:[row('4','C',75)]})});
  assert.equal((await flow.run(bound,{maxTurns:3})).deliverable,true);
  const pending=flow.run(bound,{maxTurns:0});
  assert.equal((await pending).deliverable,true);
});
test('neither replay nor native callback delivers an old snapshot after an edit',async t=>{
  const {flow,bound,table,calls}=liveFixture(t);
  await flow.run(bound,{maxTurns:3});
  const replay=flow.run(bound,{maxTurns:0});
  table.apply({remove:['2']});
  assert.equal((await replay).deliverable,false);
  await assert.rejects(flow.dispatch(bound,{autoCost:true,maxTurns:1,native:async input=>{
    assert.equal(JSON.parse(input.left).groupTotals[0].total,120);
    table.apply({remove:['1']});
    return 'old total';
  }}),{code:'PLAN_CHANGED'});
  assert.equal(calls.length,3);
});

for(const failed of [true,false]){
  test('two zero-turn receipts prefer an approved answer over failed structured='+failed,async t=>{
    const {flow,calls}=liveFixture(t,(tag,table,req)=>{
      if(tag==='L' && !!req.structured===failed)throw new Error('fixture failure');
    });
    const simple={...task,parallel:false};
    for(const flag of [true,false]){
      const r=await flow.run({...simple,structured:flag},{maxTurns:3});
      assert.equal(r.deliverable,flag!==failed);
    }
    const count=calls.length;
    const plan=flow.preview(simple,{maxTurns:0});
    assert.equal(plan.format.selected,failed?'text':'structured');
    assert(!Object.hasOwn(plan,'final'));
    const r=await flow.run(simple,{expected:plan,maxTurns:0});
    assert.equal(r.final,'110');
    assert.equal(r.newTurns,0);
    assert.equal(await flow.dispatch(simple,{native:()=>assert.fail('no retry'),autoCost:true,recurring:true,maxTurns:0}),'110');
    assert.equal(calls.length,count);
  });
}
test('incompatible approved answers block automatic selection without another call',async t=>{
  let attempt=0;
  const {flow,calls}=liveFixture(t,tag=>{
    if(tag!=='main')return;
    const ok={decision:'accepted',reason:'fixture',quote:''};
    return JSON.stringify({results:{L:ok,R:ok},final:'amount '+(++attempt)});
  });
  for(const flag of [true,false])await flow.run({...task,structured:flag},{maxTurns:3});
  const count=calls.length;
  assert.throws(()=>flow.preview(task),{code:'OP_CONFLICT'});
  await assert.rejects(flow.run(task,{maxTurns:3}),{code:'OP_CONFLICT'});
  assert.equal((await flow.run({...task,structured:true},{maxTurns:0})).final,'amount 1');
  assert.equal(calls.length,count);
});

test('vector history only prices the same vector length, including auto format previews',async t=>{
  const {flow}=liveFixture(t,(step,table,req)=>{
    if(req.count)return JSON.stringify({values:Array(req.count).fill(1),reason:'checked'});
  });
  const cold=flow.estimate(task);
  const big={...task,left:'large column A',right:'large column B',count:256};
  const done=await flow.run(big,{maxTurns:3});
  assert(done.deliverable);
  const plain=flow.estimate(task);
  assert.deepEqual(plain.cost.samples,{reader:0,main:0,solo:0});
  assert.deepEqual(plain.format,cold.format);
  const next={...big,summary:'change grouping'};
  assert.deepEqual(flow.estimate(next).cost.samples,{reader:2,main:1,solo:0});
  assert.deepEqual(flow.estimate({...next,count:2}).cost.samples,{reader:0,main:0,solo:0});
});
