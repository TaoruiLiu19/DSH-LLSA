// All calls use an injected reviewer. No provider, network or shared archive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Archive } from './store.mjs';
import { quickReview, previewQuick, previewResume, resumeQuick } from './quick.mjs';
import { prepareResume, checkMainCurrent } from './resume.mjs';
import { listRecent } from '../ui/history.mjs';

const workspace='main-recovery',scope={workspace,run:'revision'};
const task={...scope,pair:true,text:'sum\n【L】\nleft=7\n【R】\nright=6'};
const usage={input_tokens:40,cached_input_tokens:3,output_tokens:12};
const liveError={reason:'deadline',deadlineStage:'inference',deadlineKind:'idle',
  accepted:true,started:true,threadId:'main-previous',turnId:'turn-previous'};
const blocked=e=>['RECOVERY_UNAVAILABLE','PLAN_CHANGED','ARCHIVE_INTEGRITY'].includes(e.code);
const args=p=>({...scope,ticket:p.ticket,maxTurns:1});

function setup(t){
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-main-recovery-')),archives=[],calls=[];
  const open=()=>{const a=new Archive(temp.path,workspace);archives.push(a);return a;};
  const a=open();
  t.after(()=>{for(const db of archives)db.close();temp.remove()});
  const review=({failure,before,dispute=false}={})=>async(req,opts)=>{
    const {step,brief,count}=req;
    const n=calls.push({step:step??'@main',brief,patient:opts?.patient});
    const value=step==='L'?7:6;
    let text;
    if(step){
      if(count)text=JSON.stringify({values:[value],reason:'checked'});
      else if(req.structured)text=JSON.stringify({answer:String(value),check:'row verified',exceptions:[]});
      else text=String(value);
    }else{
      if(before)await before();
      if(failure)throw Object.assign(new Error('private message'),failure);
      const ok={decision:'accepted',reason:'verified',quote:''};
      const no={decision:'rejected',reason:'mismatch',quote:'right=6'};
      text=JSON.stringify({results:{L:ok,R:dispute?no:ok},final:'13'});
    }
    return {threadId:'thread-'+n,turnId:'turn-'+n,usage,text};
  };
  const fail=(input=task,failure=liveError)=>quickReview(a,input,{review:review({failure})});
  const preview=()=>previewResume(a,scope);
  const confirm=(p,options={},db=a)=>resumeQuick(db,args(p),{review:review(options),patient:true});
  return {a,open,calls,review,fail,preview,confirm};
}

for(const metered of [false,true])test('one coordinator only, historical usage retained, metered='+metered,async t=>{
  const f=setup(t);
  const input={...task,count:1};
  const failed=await f.fail(input,{...liveError,...(metered?{usage}:{})});
  assert.equal(failed.status,'incomplete');
  assert.deepEqual(f.calls.map(r=>r.step),['L','R','@main']);
  assert.equal((await quickReview(f.a,input,{review:f.review()})).newTurns,0);
  const plan=f.preview();
  assert.equal(plan.kind,'main');
  assert.equal(plan.plannedTurns,1);
  assert.deepEqual(plan.kept,['L','R']);
  assert.equal(plan.missing,'@main');
  assert.deepEqual(plan.keepRefs,failed.results.map(r=>r.ref));
  assert.equal(plan.previousUsageUnknown,!metered);
  assert.deepEqual(plan.previousKnownUsage,metered?{input:120,cached:9,output:36}:{input:80,cached:6,output:24});
  assert.equal(f.preview().ticket,plan.ticket);
  assert.throws(()=>prepareResume(f.a,scope,{preview:true}),blocked);
  for(const maxTurns of [0,2,3,undefined]) {
    await assert.rejects(resumeQuick(f.a,{...args(plan),maxTurns},{review:f.review()}),{code:'TURN_LIMIT'});
  }
  await assert.rejects(f.confirm({...plan,ticket:'0'.repeat(64)}),{code:'PLAN_CHANGED'});
  assert.equal(f.calls.length,3);
  const done=await f.confirm(plan,{},f.open());
  assert.equal(done.status,'reviewed');
  assert.equal(done.newTurns,1);
  assert.equal(done.coverage.complete,true);
  assert.equal(done.final,'13');
  assert.deepEqual(done.calls.map(r=>r.step),['@main']);
  assert.deepEqual(done.results.map(r=>r.ref),plan.keepRefs);
  assert.equal(done.recovery.previousUsageUnknown,!metered);
  assert.deepEqual(done.recovery.previousKnownUsage,plan.previousKnownUsage);
  assert.equal(done.recovery.kind,'main');
  assert.equal(f.calls.at(-1).patient,true);
  assert.equal(f.calls.at(-1).brief,f.calls[2].brief);
  assert.equal((await f.confirm(plan,{},f.open())).newTurns,0);
  assert.equal(f.preview().plannedTurns,0);
  const replay=await quickReview(f.open(),{...input,maxTurns:0},{review:f.review()});
  assert.equal(replay.final,'13');
  assert.equal(replay.newTurns,0);
  assert.equal(f.calls.length,4);
  const history=listRecent(f.a,workspace)[0];
  assert.equal(history.knownTurns,metered?4:3);
  assert.equal(history.unknownTurns,metered?0:1);
  assert.equal(history.tokens,(metered?4:3)*52);
  const record=f.a.db.prepare('SELECT * FROM pair_recovery').get();
  assert.deepEqual(JSON.parse(record.initial_quick),JSON.parse(JSON.stringify(failed)));
  assert.equal(JSON.parse(record.final_quick).newTurns,1);
  assert.equal(previewQuick(f.a,{...input,run:'other'}).plannedTurns,1);
});

test('a restored main requires both current approvals on every replay',async t=>{
  const f=setup(t);
  await f.fail();
  const p=f.preview();
  assert.equal((await f.confirm(p)).final,'13');
  assert.equal((await f.confirm(p)).final,'13');
  f.a.db.prepare("UPDATE entries SET decision='rejected' WHERE target_ref=?").run(p.keepRefs[1]);
  const replay=await f.confirm(p,{},f.open());
  assert.equal(replay.historical,true);
  assert.equal(replay.final,undefined);
  assert.equal(replay.newTurns,0);
  assert.equal(f.calls.length,4);
});

test('a pending coordinator remains unconfirmed across connections, without another call',async t=>{
  const f=setup(t);
  await f.fail();
  const pending=Promise.withResolvers(),entered=Promise.withResolvers();
  const p=f.preview();
  const first=f.confirm(p,{before:async()=>{entered.resolve();await pending.promise}});
  await entered.promise;
  try{
    const race=await f.confirm(p,{},f.open());
    assert.equal(race.status,'unconfirmed');
    assert.equal(race.newTurns,0);
    assert.equal(f.preview().plannedTurns,0);
    assert.equal(f.calls.length,4);
  }finally{pending.resolve()}
  assert.equal((await first).final,'13');
});

test('a process lost after reservation cannot trigger another request, and stale evidence fails preflight',async t=>{
  const f=setup(t);
  await f.fail();
  const p=f.preview(),job=prepareResume(f.a,args(p),{quick:true});
  checkMainCurrent(f.a,job);
  f.open().submit({...scope,opId:'edit',text:'changed',expectedVersion:1});
  assert.throws(()=>checkMainCurrent(f.a,job),{code:'PLAN_CHANGED'});
  assert.equal((await f.confirm(p,{},f.open())).status,'unconfirmed');
  assert.equal(f.calls.length,3);
});

test('a second coordinator failure is terminal, including unknown usage',async t=>{
  const f=setup(t);
  await f.fail();
  const p=f.preview();
  const r=await f.confirm(p,{failure:liveError});
  assert.equal(r.status,'incomplete');
  assert.equal(r.newTurns,1);
  assert.equal(r.final,undefined);
  assert.equal(f.preview().plannedTurns,0);
  assert.equal((await f.confirm(p)).newTurns,0);
  assert.equal(listRecent(f.a,workspace)[0].unknownTurns,2);
  assert.equal(f.calls.length,4);
});

test('an explicit rejection on the new coordinator withholds the final',async t=>{
  const f=setup(t);
  await f.fail(task,{reason:'runtime',started:true,accepted:true});
  const p=f.preview();
  const r=await f.confirm(p,{dispute:true});
  assert.equal(r.status,'disputed');
  assert.equal(r.final,undefined);
  assert.equal((await f.confirm(p)).final,undefined);
  assert.equal(f.calls.length,4);
});

test('a metered malformed response can be replaced once without paying for readers again',async t=>{
  const f=setup(t);
  const reader=f.review();
  const broken=await quickReview(f.a,task,{review:async(r,o)=>{
    const reply=await reader(r,o);
    if(!r.step)reply.text='invalid JSON';
    return reply;
  }});
  assert.equal(broken.reason,'response_invalid');
  const p=f.preview();
  assert.equal(p.previousUsageUnknown,false);
  assert.equal((await f.confirm(p)).newTurns,1);
  assert.equal(f.calls.length,4);
});

for(const incremental of [false,true])test('recovered structured pair sends full audit details, incremental='+incremental,async t=>{
  const f=setup(t);
  const source={...task,run:'source',structured:true,incremental};
  await quickReview(f.a,source,{review:f.review()});
  const updated={...source,run:scope.run,text:'another '+source.text};
  const old=await f.fail(updated);
  assert.equal(old.structured,true);
  assert.equal(old.reused.length,2);
  assert.equal(old.communication.mode,'structured');
  assert(f.calls.at(-1).brief.includes('row verified'));
  const p=f.preview();
  assert.equal(p.plannedTurns,1);
  assert.deepEqual(p.previousKnownUsage,{input:0,cached:0,output:0});
  const result=await f.confirm(p);
  assert.equal(result.structured,true);
  assert.equal(result.coverage.complete,true);
  assert.equal(result.communication.mode,'full');
  assert.equal(result.communication.layout,'separate');
  const wire=JSON.parse(f.calls.at(-1).brief);
  assert.equal(result.communication.sentBytes,Buffer.byteLength(JSON.stringify(wire.candidates)));
  assert.deepEqual(wire.candidates,old.results.map(({step,text})=>{
    const entry=JSON.parse(text);
    return {step,text:entry.answer,check:entry.check,exceptions:entry.exceptions};
  }));
  assert(wire.candidates.every(c=>c.check==='row verified'));
  assert.equal(f.calls.length,5);
  assert.equal(previewQuick(f.open(),{...updated,run:'next'}).plannedTurns,1);
});

test('structured partial pairs retain the original reader contract on the two-turn path',async t=>{
  const f=setup(t),read=f.review();
  const request={...task,structured:true};
  const old=await quickReview(f.a,request,{review:async(r,o)=>{
    if(r.step==='R')throw Object.assign(new Error('timeout'),liveError);
    return read(r,o);
  }});
  assert.equal(old.reason,'partial');
  const p=f.preview();
  assert.equal(p.plannedTurns,2);
  const result=await resumeQuick(f.a,{...args(p),maxTurns:2},{review:read});
  assert.equal(result.coverage.complete,true);
  assert.equal(result.communication.mode,'full');
  assert.equal(result.calls[0].step,'R');
  assert.equal(result.calls[1].step,'@main');
  assert.equal(previewQuick(f.open(),{...request,run:'next'}).plannedTurns,1);
});

test('explicitly recover after a confirmed pre-submission failure, without billing a phantom call',async t=>{
  for(const failure of [
    {reason:'runtime',stage:'account',accountIssue:'transport'},
    {reason:'runtime',stage:'startup'},
    {reason:'deadline',stage:'stopped',deadlineStage:'setup'},
  ]){
    const f=setup(t);
    const r=await f.fail(task,{...failure,started:false,accepted:false});
    assert.equal(r.newTurns,2);
    assert.deepEqual(r.calls.map(c=>c.step),['L','R']);
    assert.equal(r.mainSetup.stage,failure.stage);
    assert.equal(listRecent(f.a,workspace)[0].main,true);
    assert.equal(listRecent(f.a,workspace)[0].unknownTurns,0);
    assert.equal(r.mainSetup.accountIssue,failure.accountIssue);
    assert.equal((await quickReview(f.a,task,{review:f.review()})).newTurns,0);
    const p=f.preview();
    assert.equal(p.previousUsageUnknown,false);
    assert.equal(p.plannedTurns,1);
    const done=await f.confirm(p);
    assert.equal(done.status,'reviewed');
    assert.equal(done.newTurns,1);
    assert.equal((await f.confirm(p)).newTurns,0);
    assert.deepEqual(f.calls.map(c=>c.step),['L','R','@main','@main']);
  }
});

test('a contradictory admission stays on the ledger and never becomes a free setup failure',async t=>{
  const f=setup(t);
  const r=await f.fail(task,{started:false,accepted:true,turnId:'submitted',reason:'runtime'});
  assert.equal(r.mainSetup,undefined);
  assert.equal(r.newTurns,3);
  assert.equal(f.preview().previousUsageUnknown,true);
  assert.equal((await quickReview(f.a,task,{review:f.review()})).newTurns,0);
  assert.equal(f.calls.length,3);
});

test('a cancellation, preflight failure, ordinary result or disputed result is not a failed main turn',async t=>{
  for(const input of [{failure:{reason:'cancelled',started:true}},{failure:{reason:'deadline',started:false}},{},{dispute:true}]){
    const f=setup(t);
    await quickReview(f.a,task,{review:f.review(input)});
    assert.throws(f.preview,blocked);
  }
});

test('candidate replacement, tampered material and prior decisions block confirmation before spending',async t=>{
  const edits=[
    a=>a.db.exec("UPDATE entries SET body=x'6162' WHERE kind='input'"),
    a=>a.db.exec("UPDATE entries SET body=x'6162' WHERE kind='result' AND step='R'"),
    a=>a.db.exec("UPDATE quick_reviews SET digest='changed'"),
    a=>a.db.exec("UPDATE quick_reviews SET receipt='malformed'"),
    a=>a.db.exec("UPDATE consult_runs SET receipt='malformed'"),
    a=>a.db.exec("UPDATE quick_reviews SET receipt=json_set(receipt,'$.results[0].text','changed')"),
    a=>a.db.exec("UPDATE quick_reviews SET receipt=json_set(receipt,'$.calls[2].step','R')"),
    a=>a.db.exec("UPDATE consult_runs SET receipt=json_set(receipt,'$.results[1].truncated',1)"),
    a=>a.db.exec("UPDATE consult_runs SET briefs=replace(briefs,'left=7','left=5')"),
    a=>a.db.exec("UPDATE branch_plans SET steps='[\"R\",\"L\"]'"),
    a=>a.checkpoint({...scope,inputVersion:1,opId:'replace',kind:'result',step:'R',text:'8'}),
    (a,p)=>a.review({...scope,opId:'accept',ref:p.keepRefs[0],decision:'accepted',reason:'manual'}),
    a=>a.submit({...scope,opId:'edit',expectedVersion:1,text:'updated'}),
  ];
  for(const edit of edits){
    const f=setup(t);
    await f.fail();
    const p=f.preview();
    edit(f.a,p);
    assert.throws(f.preview,blocked);
    await assert.rejects(f.confirm(p),blocked);
    assert.equal(f.calls.length,3);
  }
});

for(const when of ['before','during','never'])test('reused original evidence is checked again, edit='+when,async t=>{
  const f=setup(t);
  const original={...task,run:'first',incremental:true,text:task.text.replace('left=7','left=7'+' '.repeat(300))};
  await quickReview(f.a,original,{review:f.review()});
  const updated={...original,run:scope.run,text:'another '+original.text};
  const r=await f.fail(updated);
  assert.equal(r.reused.length,2);
  assert.equal(r.newTurns,1);
  const p=f.preview();
  const edit=()=>f.open().submit({workspace,run:'first',opId:'edit',expectedVersion:1,text:'updated'});
  if(when==='before'){
    edit();
    await assert.rejects(f.confirm(p),blocked);
    assert.equal(f.calls.length,4);
    return;
  }
  const answer=await f.confirm(p,{before:when==='during'?edit:null});
  assert.equal(answer.status,when==='never'?'reviewed':'incomplete');
  assert.equal(answer.final,when==='never'?'13':undefined);
  assert.equal(answer.newTurns,1);
  assert.equal(answer.aggregation.mode,'full');
  assert.deepEqual(answer.reused,r.reused);
  assert.equal(f.calls.length,5);
  assert.equal((await f.confirm(p)).newTurns,0);
});
