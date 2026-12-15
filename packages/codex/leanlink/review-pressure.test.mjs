import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {Archive} from './store.mjs';
import {createPairFlow} from './flow.mjs';
import {consult,failureDetails} from './consult.mjs';
import {chatReceipt} from './chat-receipt.mjs';
import {overloaded,pressureInfo,recordPressure,withAdmission} from './review-pressure.mjs';
import {formatReceipt,formatPlan} from '../ui/review.mjs';
import {providerHint} from '../ui/deadline.mjs';

const workspace='pressure';
const overload={providerCode:'serverOverloaded',started:true,accepted:true,reason:'runtime',stage:'inference'};
const task=key=>({summary:'sum '+key,left:'red '+key,right:'blue '+key});
function setup(t){
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-pressure-'));
  const a=new Archive(temp.path,workspace);
  const flows=[];
  function open(review){
    const flow=createPairFlow({workspace,home:temp.path,review});
    flows.push(flow);
    return flow;
  }
  t.after(()=>{for(const f of flows)f.close();a.close();temp.remove();});
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  return {a,open,advance:ms=>now+=ms};
}
function success(step,i){
  const ok={quote:'',reason:'checked',decision:'accepted'};
  return {text:step?'ok':JSON.stringify({results:{L:ok,R:ok},final:'done'}),
    threadId:'thread-'+i,turnId:'turn-'+i,usage:{input_tokens:11,cached_input_tokens:2,output_tokens:4}};
}

test('bounded overload protection ignores untrusted text, setup, quota, timeouts and other workspaces',t=>{
  const {a,advance}=setup(t);
  for(const e of [undefined,{},new Error('serverOverloaded'),{providerCode:'usageLimitExceeded',httpStatus:429},
    {httpStatus:'503'},{providerCode:'responseStreamDisconnected'},{...overload,started:false},
    {...overload,accepted:false},{...overload,reason:'deadline'},{...overload,reason:'cancelled'}]){
    recordPressure(a,workspace,e);
    assert.equal(overloaded(e),false);
    assert.equal(pressureInfo(a,workspace),undefined);
  }
  assert.deepEqual(failureDetails({providerCode:'secret',httpStatus:302}),{});
  for(const [i,err] of [overload,{providerCode:'rateLimitExceeded'},{httpStatus:429},{httpStatus:503},overload].entries()){
    recordPressure(a,workspace,err);
    assert.deepEqual(pressureInfo(a,workspace),{serial:true,busy:false,retryAfterMs:Math.min(8,2**i)*1000});
    assert.equal(pressureInfo(a,'other'),undefined);
  }
  advance(60_001);
  assert.equal(pressureInfo(a,workspace),undefined);
  recordPressure(a,workspace,overload);
  assert.equal(pressureInfo(a,workspace).retryAfterMs,1000);
  assert.match(providerHint({httpStatus:429}),/限流/);
  assert.match(providerHint({providerCode:'usageLimitExceeded'}),/上限/);
  assert.match(providerHint({providerCode:'responseStreamDisconnected'}),/中断/);
  assert.equal(providerHint({providerCode:'secret'}),'');
  const hidden=formatReceipt({status:'reviewed',historical:true,coverage:{complete:true},results:[]});
  assert.match(hidden,/已隐藏汇总/);
  assert.doesNotMatch(hidden,/全部验收通过/);
});

test('one accepted overload never retries or starts an unsent peer, including compact MCP receipts',async t=>{
  const {a}=setup(t);
  const req={workspace,run:'job',text:'Sum independently.\n【L】\nred\n【R】\nblue',
    branches:[{step:'L',brief:'count red',from:'【L】',until:'【R】'},{step:'R',brief:'count blue',from:'【R】'}]};
  let count=0;
  const review=async()=>{
    count++;
    throw Object.assign(new Error('DO NOT ECHO'),overload,{setupRetryable:true});
  };
  const result=await consult(a,req,{review,parallel:false});
  assert.equal(count,1);
  assert.equal(result.results[1].started,false);
  assert.equal(result.results[1].error,'skipped');
  const compact=chatReceipt(result);
  assert.equal(compact.results[0].providerCode,'serverOverloaded');
  assert.deepEqual(compact.unknownUsageSteps,['L']);
  assert.equal(compact.usage,null);
  assert.doesNotMatch(JSON.stringify(result),/DO NOT ECHO/);
  assert.equal(pressureInfo(a,workspace).retryAfterMs,1000);
  assert.equal((await consult(a,req,{review})).replayed,true);
  assert.equal(count,1);
});

test('a sibling still in preflight stops when the already accepted reader reports pressure',async t=>{
  const {open}=setup(t);
  const preflight=Promise.withResolvers();
  const sent=[];
  const flow=open(async({step},opts)=>{
    if(step==='L'){
      sent.push(step);
      await preflight.promise;
      throw Object.assign(new Error('fixture'),overload);
    }
    preflight.resolve();
    await new Promise(resolve=>setImmediate(resolve));
    if(!opts.beforeSubmit())throw Object.assign(new Error('fixture'),{started:false,accepted:false,reason:'stale'});
    sent.push(step);
    return success(step,2);
  });
  const r=await flow.run(task('preflight'),{maxTurns:3});
  assert.deepEqual(sent,['L']);
  assert.equal(r.newTurns,1);
  assert.equal(r.results[1].error,'skipped');
  assert.equal(r.results[1].started,false);
  assert.equal(r.calls[0].providerCode,'serverOverloaded');
});

test('two independent connections share one permit, replay remains free and parallelism returns',async t=>{
  const {a,open,advance}=setup(t);
  const hold=Promise.withResolvers(),ready=Promise.withResolvers();
  let peak=0,active=0,count=0;
  const review=async({step})=>{
    const id=++count;
    if(id===2)throw Object.assign(new Error('hidden'),overload);
    if(id===3){ready.resolve();await hold.promise;}
    peak=Math.max(peak,++active);
    await wait(20);
    --active;
    return success(step,id);
  };
  const first=open(review),other=open(review);
  const initial=await first.run({...task('failed'),parallel:false},{maxTurns:3});
  assert.match(formatReceipt(initial),/过载/);
  assert.equal(initial.reason,'partial');
  const expected=other.previewResume(task('failed'));
  assert.equal(expected.plannedTurns,2);
  assert.equal(expected.pressure.retryAfterMs,1000);
  const plan=other.preview(task('cancelled'));
  assert.match(formatPlan(plan),/等待 1 秒/);
  const ctrl=new AbortController();
  const cooling=other.resume(task('failed'),{maxTurns:2,expected,signal:ctrl.signal});
  const pending=other.run(task('cancelled'),{maxTurns:3,signal:ctrl.signal});
  ctrl.abort();
  await Promise.all([cooling,pending].map(p=>assert.rejects(p,{name:'AbortError'})));
  assert.equal(other.preview(task('cancelled')).plannedTurns,3);
  assert.equal(other.previewResume(task('failed')).ticket,expected.ticket);
  assert.equal(count,2);
  advance(1001);
  const firstJob=first.run(task('one'),{maxTurns:3});
  await ready.promise;
  try{
    const busy=other.preview(task('two'));
    assert.equal(busy.pressure.busy,true);
    assert.match(formatPlan(busy),/稍后/);
    await assert.rejects(other.run(task('two'),{maxTurns:3}),{code:'REVIEW_BUSY'});
    await assert.rejects(other.resume(task('failed'),{maxTurns:2,expected}),{code:'REVIEW_BUSY'});
    assert.equal(other.preview(task('two')).plannedTurns,3);
    assert.equal(other.previewResume(task('failed')).plannedTurns,2);
    const replay=await other.run(task('failed'),{maxTurns:0});
    assert.equal(replay.replayed,true);
    assert.equal(replay.newTurns,0);
    assert.equal(count,3);
  }finally{hold.resolve();}
  assert.equal((await firstJob).deliverable,true);
  assert.equal(peak,1);
  assert.equal(pressureInfo(a,workspace).busy,false);
  assert.equal((await other.resume(task('failed'),{maxTurns:2,expected})).newTurns,2);
  assert.equal(count,7);
  advance(60_001);
  assert.equal(other.preview(task('two')).pressure,undefined);
  assert.equal((await other.run(task('two'),{maxTurns:3})).deliverable,true);
  assert.equal(peak,2);
});

test('a renewed overload during the bounded delay cannot trigger a second wait or claim',async t=>{
  const {a,advance}=setup(t);
  recordPressure(a,workspace,overload);
  advance(995);
  let executions=0;
  const job=withAdmission(a,undefined,admit=>a.transaction(()=>admit({workspace})),()=>executions++);
  recordPressure(a,workspace,overload);
  await assert.rejects(job,{code:'REVIEW_BUSY'});
  assert.equal(executions,0);
  assert.equal(pressureInfo(a,workspace).busy,false);
});

test('an expired permit is reclaimable and late cleanup cannot remove its replacement',async t=>{
  const {a,advance}=setup(t);
  recordPressure(a,workspace,overload);
  advance(1001);
  const start=execute=>withAdmission(a,undefined,admit=>a.transaction(()=>admit({workspace})),execute);
  const old=Promise.withResolvers(),current=Promise.withResolvers();
  const first=start(()=>old.promise);
  advance(61_000);
  assert.equal(pressureInfo(a,workspace).busy,true);
  advance(12*60_000);
  assert.equal(pressureInfo(a,workspace),undefined);
  recordPressure(a,workspace,overload);
  advance(1001);
  const next=start(()=>current.promise);
  old.resolve();
  await first;
  assert.equal(pressureInfo(a,workspace).busy,true);
  current.reject(new Error('fixture'));
  await assert.rejects(next,/fixture/);
  assert.equal(pressureInfo(a,workspace).busy,false);
});
