import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPairFlow,createRowTotals} from './flow.mjs';

const task={summary:'combine',shared:'units',left:'red',right:'blue',parallel:false,structured:'auto'};
const changed={code:'PLAN_CHANGED'};
const invalid={code:'INVALID_ARGUMENT'};
const workspace='resolve';
function fixture(t,fail,hook){
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-flow-resume-'));
  const calls=[];
  const flow=createPairFlow({workspace,home:temp.path,patient:true,review:async(req,opts)=>{
    const step=req.step??'main',n=calls.push({step,brief:req.brief,patient:opts.patient});
    if(n===fail)throw Object.assign(new Error('fixture only'),{started:true,accepted:true,stage:'inference',
      reason:'runtime',providerCode:'responseStreamDisconnected',threadId:'broken',turnId:'incomplete'});
    await hook?.(n,opts);
    const ok={quote:'',reason:'checked',decision:'accepted'};
    const text=req.step?(req.structured?JSON.stringify({answer:step,check:'basis'+step,exceptions:[]}):'basis'+step):
      JSON.stringify({results:{L:ok,R:ok},final:'together'});
    return {text,threadId:'thread-'+n,turnId:'turn-'+n,usage:{input_tokens:50,cached_input_tokens:4,output_tokens:8}};
  }});
  t.after(()=>{flow.close();temp.remove();});
  return {flow,calls};
}
test('recovery requires the same task, scope, signed plan and exact new budget',async t=>{
  const {flow,calls}=fixture(t,2);
  assert.throws(()=>flow.previewResume(task),changed);
  const initial=await flow.run(task,{maxTurns:3});
  assert.equal(initial.deliverable,false);
  const plan=flow.previewResume(task);
  assert.deepEqual([plan.kept,plan.missing,plan.plannedTurns],['L','R',2]);
  assert.deepEqual(plan.previousKnownUsage,{input:50,cached:4,output:8});
  assert.equal(plan.previousUsageUnknown,true);
  const opts={expected:plan,maxTurns:2};
  for(const patch of [{summary:'other'},{shared:'new'},{right:'changed'},{structured:true}]){
    await assert.rejects(flow.resume({...task,...patch},opts),changed);
  }
  for(const patch of [{workspace:'other'},{run:'other'},{inputVersion:2},{ticket:'0'.repeat(64)}]){
    await assert.rejects(flow.resume(task,{...opts,expected:{...plan,...patch}}),changed);
  }
  for(const bad of [{},{maxTurns:2},{expected:plan},{...opts,maxTurns:1},{...opts,maxTurns:3},
    {...opts,expected:{...plan,ticket:'x'}}])await assert.rejects(flow.resume(task,bad),invalid);
  const cancelled=AbortSignal.abort();
  await assert.rejects(flow.resume(task,{...opts,signal:cancelled}),{name:'AbortError'});
  assert.equal(calls.length,2);
  const result=await flow.resume(task,opts);
  assert.equal(result.newTurns,2);
  assert.equal(result.deliverable,true);
  assert.equal(result.final,'together');
  assert.deepEqual(result.recovery.previousKnownUsage,plan.previousKnownUsage);
  assert.equal(result.recovery.previousUsageUnknown,true);
  assert.deepEqual(calls.map(r=>r.step),['L','R','R','main']);
  assert(calls.every(r=>r.patient));
  const replay=flow.previewResume(task);
  assert.equal(replay.plannedTurns,0);
  for(const r of [await flow.resume(task,{expected:replay,maxTurns:0}),await flow.resume(task,opts),await flow.run(task,{maxTurns:0})]){
    assert.equal(r.deliverable,true);
    assert.equal(r.newTurns,0);
    assert.equal(r.replayed,true);
  }
  assert.equal(calls.length,4);
});

test('the dispatch error points to a free preview without launching a fallback',async t=>{
  const {flow,calls}=fixture(t,2);
  let native=0;
  const request=()=>flow.dispatch(task,{maxTurns:3,requirePair:true,native:()=>native++});
  for(let i=0;i<2;i++)await assert.rejects(request(),error=>{
    assert.equal(error.code,'NOT_APPROVED');
    assert.equal(error.details.providerCode,'responseStreamDisconnected');
    assert.equal(error.details.run,flow.previewResume(task).run);
    assert.match(error.message,/previewResume/);
    return true;
  });
  assert.equal(native,0);
  assert.equal(calls.length,2);
});

test('failed coordinator gets both original structured checks, concurrent confirmations cannot duplicate it',async t=>{
  const gate=Promise.withResolvers();
  const {flow,calls}=fixture(t,3,n=>n===4?gate.promise:undefined);
  const input={...task,structured:true,incremental:true};
  await flow.run(input,{maxTurns:3});
  const plan=flow.previewResume(input);
  assert.equal(plan.kind,'main');
  assert.equal(plan.plannedTurns,1);
  assert.deepEqual(plan.previousKnownUsage,{input:100,cached:8,output:16});
  const opts={expected:plan,maxTurns:1};
  const pending=flow.resume(input,opts);
  try{
    assert.throws(()=>flow.close(),invalid);
    const second=await flow.resume(input,opts);
    assert.equal(second.newTurns,0);
    assert.equal(second.deliverable,false);
    assert.equal(second.final,undefined);
  }finally{gate.resolve();}
  const r=await pending;
  assert.equal(r.deliverable,true);
  assert.equal(r.newTurns,1);
  assert.equal(r.recovery.kind,'main');
  assert.deepEqual(calls.map(c=>c.step),['L','R','main','main']);
  assert.match(calls[3].brief,/basisL/);
  assert.match(calls[3].brief,/basisR/);
});

test('live totals changing before coordinator admission prevent stale delivery',async t=>{
  const rows=createRowTotals([{id:'r',group:'A',amount:10}]);
  const input={...task,left:rows.branch('sum A',['A'])};
  let before,after;
  const {flow,calls}=fixture(t,3,(n,opts)=>{
    if(n!==4)return;
    before=opts.beforeSubmit();
    rows.apply({upsert:[{id:'r',group:'A',amount:12}]});
    after=opts.beforeSubmit();
  });
  await flow.run(input,{maxTurns:3});
  const plan=flow.previewResume(input);
  const r=await flow.resume(input,{expected:plan,maxTurns:1});
  assert.equal(before,true);
  assert.equal(after,false);
  assert.equal(r.deliverable,false);
  assert.equal(r.final,undefined);
  assert.throws(()=>flow.previewResume(input),changed);
  assert.equal(calls.length,4);
});
