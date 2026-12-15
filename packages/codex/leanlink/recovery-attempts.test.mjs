import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Archive} from './store.mjs';
import {createPairFlow} from './flow.mjs';
import {previewResume,quickReview,resumeQuick} from './quick.mjs';
import {consult, failureDetails} from './consult.mjs';
import {chatReceipt} from './chat-receipt.mjs';
import {listRecent,readRecent} from '../ui/history.mjs';
import {formatReceipt} from '../ui/review.mjs';
import {pressureInfo} from './review-pressure.mjs';

const input={summary:'give total',left:'left 2',right:'right 3',structured:true,incremental:true,parallel:false,directKeys:['L','R']};
const workspace='reconnect',scope={workspace,run:'case'};
const task={...scope,pair:true,parallel:false,text:'sum\n【L】\nleft 2\n【R】\nright 3'};
const usage={input_tokens:50,cached_input_tokens:0,output_tokens:5};
const down={started:false,accepted:false,stage:'account',reason:'runtime',accountIssue:'transport'};
const missing={started:true,accepted:true,reason:'deadline',stage:'stopped',deadlineStage:'inference',threadId:'th',turnId:'accepted'};
function lab(t,failures={}){
  const dir=mkdtempDisposableSync(join(tmpdir(),'llsa-retry-')),home=dir.path;
  const a=new Archive(home,workspace),calls=[];
  const review=async(req,opt)=>{
    const k=req.step??'main',n=calls.push(k);
    if(opt.beforeSubmit)assert(opt.beforeSubmit());
    if(failures[n])throw Object.assign(new Error('private'),failures[n]);
    const str=req.step==='L'?'[2]':'[3]';
    const text=req.step?(req.structured?JSON.stringify({answer:str,check:'checked',exceptions:[]}):str):
      JSON.stringify({L_ok:true,L_quote:'',L_check:'two',R_ok:true,R_quote:'',R_check:'three',final:'{"total":5}'});
    return {threadId:'t'+n,turnId:'i'+n,usage,text,
      telemetry:{initMs:2,elapsedMs:10,notices:4,meter:'valid',account:[{ms:3,kind:'ok',secret:'private'}]}};
  };
  review.guarded=true;
  const flow=createPairFlow({home,workspace,review});
  const restart=plan=>flow.resume(input,{expected:plan,maxTurns:plan.plannedTurns});
  t.after(()=>{flow.close();a.close();dir.remove()});
  return {flow,a,review,calls,home,restart,first:()=>flow.run(input,{maxTurns:3})};
}
function verifySuccess(f,r){
  assert.equal(r.deliverable,true);
  assert.deepEqual(JSON.parse(r.final),{L:[2],R:[3],total:5});
  assert.deepEqual(r.copiedKeys,['L','R']);
  assert.equal(readRecent(f.a,workspace,r.run).final,r.final);
  assert.doesNotMatch(JSON.stringify(r),/private/);
  const row=listRecent(f.a,workspace)[0];
  assert.equal(row.knownTurns,3);assert.equal(row.tokens,165);
}
test('all roles unsent: no automatic restart, explicit version-bound budget, one winner and replay',async t=>{
  const f=lab(t,{1:down});
  const failed=await f.first();
  assert.equal(failed.newTurns,0);assert.equal(failed.reason,'failed');
  assert.match(formatReceipt(failed),/均未提交/);
  assert.equal((await f.first()).newTurns,0);
  const p=f.flow.previewResume(input);
  assert.equal(p.kind,'restart');assert.equal(p.plannedTurns,3);
  assert.deepEqual(p.missing,['L','R']);
  assert.equal(listRecent(f.a,workspace)[0].restart,true);
  await assert.rejects(f.flow.resume(input,{maxTurns:2,expected:p}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(f.restart({...p,ticket:'0'.repeat(64)}),{code:'PLAN_CHANGED'});
  const [one,two]=await Promise.all([f.restart(p),f.restart(p)]);
  const r=one.deliverable?one:two;
  verifySuccess(f,r);
  assert.equal(one.newTurns+two.newTurns,3);
  assert.equal(f.flow.previewResume(input).plannedTurns,0);
  assert.equal((await f.restart(p)).newTurns,0);
  assert.equal((await f.flow.run(input,{maxTurns:0})).final,r.final);
  assert.deepEqual(f.calls,['L','L','R','main']);
});
for(const [title,at,plans,expected]of [
 ['missing reader preflight',[2,3],[2,2],['L','R','R','R','main']],
 ['restored reader, then main preflight',[2,4],[2,1],['L','R','R','main','main']],
 ['main only preflight',[3,4],[1,1],['L','R','main','main','main']],
 ['second failure before any submission',[1,2],[3,3],['L','L','L','R','main']],
 ['restart retained one side, then main preflight',[1,3,5],[3,2,1],['L','L','R','R','main','main']],
 ['restart both, then main preflight',[1,4],[3,1],['L','L','R','main','main']],
])test('rotate ticket after a proven setup failure: '+title,async t=>{
  const f=lab(t,Object.fromEntries(at.map(i=>[i,{...down,stage:'startup',accountIssue:undefined}])));
  let r=await f.first();const tickets=new Set();
  for(const n of plans){
    assert(!r.deliverable);
    const p=f.flow.previewResume(input);
    assert.equal(p.plannedTurns,n);
    assert(!tickets.has(p.ticket));tickets.add(p.ticket);
    assert.equal(f.flow.previewResume(input).ticket,p.ticket);
    r=await f.restart(p);
    const old=await f.restart(p);
    assert.equal(old.newTurns,0);
  }
  verifySuccess(f,r);
  assert.deepEqual(f.calls,expected);
  assert.equal((await f.flow.run(input,{maxTurns:0})).final,r.final);
  assert.equal(f.a.db.prepare('SELECT count(*) AS n FROM pair_recovery_attempts').get().n,plans.length-1);
});
test('a missing reader with prior unknown usage retains that uncertainty through a setup failure',async t=>{
  const f=lab(t,{2:missing,3:{...down,stage:'startup'}});
  await f.first();
  const first=f.flow.previewResume(input);assert(first.previousUsageUnknown);
  await f.restart(first);
  const p=f.flow.previewResume(input);
  assert(p.previousUsageUnknown);assert.equal(p.previousKnownUsage.input,50);
  const done=await f.restart(p);verifySuccess(f,done);
  assert.equal(listRecent(f.a,workspace)[0].unknownTurns,1);
  assert(done.recovery.previousUsageUnknown);
});
test('a recovery that actually started, or with missing terminal proof, remains one-shot',async t=>{
  for(const e of [missing,{...down,turnId:'ambiguous'},{...down,usage},{...down,accepted:true}]){
    const f=lab(t,{2:{...down,stage:'startup'},3:e});
    await f.first();
    const p=f.flow.previewResume(input);const r=await f.restart(p);
    assert(!r.deliverable);assert.equal(r.newTurns,1);
    assert.equal(f.flow.previewResume(input).plannedTurns,0);
    assert.equal((await f.restart(p)).newTurns,0);
    assert.equal(f.calls.length,3);
  }
});
test('all-failed is not proof of zero spend: pending, charged or unverified attempts cannot restart',async t=>{
  for(const fail of [missing,{...down,accepted:true},{...down,usage},{...down,turnId:'seen'},
    {...down,observed:{progress:true}},...[{admissionMs:0},{meter:'invalid'},{meter:'valid'},
      {retries:2},{firstEventMs:0},{setupMs:1}].map(telemetry=>({...down,telemetry})),{...down,started:undefined},{...down,reason:'cancelled'}]){
    const f=lab(t,{1:fail});await f.first();
    assert.throws(()=>f.flow.previewResume(input),{code:'RECOVERY_UNAVAILABLE'});
    assert.equal(f.calls.length,1);
  }
});
test('live retry signals stop a pending sibling and leave one recoverable answer',async t=>{
  for(const restart of [false,true]){
    const f=lab(t,restart?{1:{...down,stage:'startup'}}:{});
    if(restart)await f.first();
    const review=async(req,opts)=>{
      opts.onPressure({telemetry:{retries:2}});
      // The warning follows admission. This reader has already started.
      return f.review(req,{});
    };
    review.guarded=true;
    const result=restart ? await resumeQuick(f.a,{...f.flow.previewResume(input),maxTurns:3},{review}) :
      await quickReview(f.a,task,{review});
    assert.equal(result.reason,'partial');
    assert.equal(result.newTurns,1);
    assert.equal(result.results[1].error,'skipped');
    const plan=previewResume(f.a,{workspace,run:result.run});
    assert.equal(plan.plannedTurns,2);assert.equal(plan.missing,'R');
    assert.equal(plan.previousUsageUnknown,false);
    const r=await resumeQuick(f.a,{...plan,maxTurns:2},{review:f.review});
    assert.equal(r.newTurns,2);assert.equal(r.coverage?.complete,true);
    assert.deepEqual(f.calls.slice(-3),['L','R','main']);
  }
});
test('stale restart saves the metered turn and withholds its answer',async t=>{
  const f=lab(t,{1:{...down,stage:'startup'}});
  await f.first();
  const p=f.flow.previewResume(input);
  let fresh=true;
  const review=async(...args)=>{const answer=await f.review(...args);fresh=false;return answer;};
  const r=await resumeQuick(f.a,{...p,maxTurns:3},{review,isCurrent:()=>fresh});
  assert.equal(r.reason,'stale');assert.equal(r.newTurns,1);
  assert.equal(r.calls[0].usage.input,50);
  assert(!r.results.some(x=>x.text||x.ref));assert(!r.final);
  assert.equal((await f.restart(p)).newTurns,0);
  assert.equal(f.calls.length,2);
});
test('main signals pressure once even if a retry eventually succeeds',async t=>{
  const f=lab(t);
  const review=async(req,opts)=>{
    const answer=await f.review(req,opts);
    if(!req.step){
      answer.telemetry.retries=2;
      opts.onPressure(answer);
      assert.equal(pressureInfo(f.a,workspace).serial,true);
    }
    return answer;
  };
  review.guarded=true;
  const r=await quickReview(f.a,task,{review});
  assert.equal(r.status,'reviewed');
  assert.equal(f.a.db.prepare('select strikes from review_pressure').get().strikes,1);
});
test('tampering or editing between preview and confirmation blocks the new attempt',async t=>{
  for(const edit of [
    db=>db.exec("UPDATE consult_runs SET briefs='[]'"),
    db=>db.exec("UPDATE entries SET body=x'6162' WHERE kind='input'"),
    db=>db.exec("UPDATE pair_recovery_attempts SET checkpoint='{}'"),
    db=>db.exec("UPDATE quick_reviews SET receipt=json_set(receipt,'$.calls',json('[{}]'))")
  ]){
    const f=lab(t,{2:{...down,stage:'startup'},3:{...down,stage:'startup'}});
    await f.first();await f.restart(f.flow.previewResume(input));
    const p=f.flow.previewResume(input);edit(f.a.db);
    await assert.rejects(f.restart(p),{code:'RECOVERY_UNAVAILABLE'});
    assert.equal(f.calls.length,3);
  }
});
test('chat consult can confirm both unsent steps and retains compact receipt isolation',async t=>{
  const f=lab(t,{1:{...down,stage:'startup'},2:{...down,stage:'startup'}});
  const call=args=>consult(f.a,{...scope,...args},{review:f.review,parallel:false,stopOnIncomplete:true});
  await call({text:'left right',branches:[{step:'L',brief:'left'},{step:'R',brief:'right'}]});
  const preview=()=>call({resume:'preview',inputVersion:1,maxNew:0});
  const confirm=p=>call({resume:'confirm',inputVersion:1,ticket:p.ticket,maxNew:2});
  const first=await preview();assert.equal(first.plannedTurns,2);
  assert.equal((await confirm(first)).newTurns,0);
  const next=await preview();assert.notEqual(first.ticket,next.ticket);
  const done=await confirm(next);assert.equal(done.status,'ready');assert.equal(done.newTurns,2);
  assert.equal((await confirm(next)).newTurns,0);
  assert.equal(chatReceipt(done).usage.input,100);
  assert.doesNotMatch(JSON.stringify(chatReceipt(done)),/telemetry|private/);
});
test('repeated account RPC failures followed by success still reduce parallelism',async t=>{
  const f=lab(t);
  const rpc={ms:15000,kind:'rpc',code:-32603},ok={kind:'ok',ms:4};
  const review=async(req,opts)=>{
    const reply=await f.review(req,opts);
    reply.telemetry.account=req.step==='L'?[rpc,rpc,ok]:[rpc,ok];
    return reply;
  };
  review.guarded=true;
  const result=await quickReview(f.a,task,{review});
  assert.equal(result.status,'reviewed');
  assert.deepEqual(pressureInfo(f.a,workspace),{serial:true,busy:false,retryAfterMs:0});
});
test('retry timing is bounded and cannot store free-form diagnostics',()=>{
  const recorded=list=>failureDetails({telemetry:{retries:10,retryOffsetsMs:list,elapsedMs:100}}).telemetry;
  assert.deepEqual(recorded([1,2,3,4,5,6,7,8,9,10]).retryOffsetsMs,[1,2,3,4,5,6,7,8]);
  for(const list of [[2,1],[-2],[101],['SECRET']])assert.equal(recorded(list).retryOffsetsMs,undefined);
});
test('connection telemetry is bounded, drops private data, and serializes affected work only',async t=>{
  const telemetry={retries:2,notices:5,garbage:'private',account:[{kind:'ok',ms:5,untrusted:'private'}]};
  const f=lab(t,{1:{...missing,telemetry}});
  const fail=await f.first();
  assert.equal(fail.calls[0].telemetry.retries,2);
  assert.equal(pressureInfo(f.a,workspace).serial,true);
  assert.equal(pressureInfo(f.a,'different'),undefined);
  assert.doesNotMatch(JSON.stringify(failureDetails({telemetry})),/private/);
});
