import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {Archive} from './store.mjs';
import {consult} from './consult.mjs';
import {consultationArgs} from './tools.mjs';
import {chatReceipt} from './chat-receipt.mjs';
import {previewQuick,previewResume,quickReview,resumeQuick} from './quick.mjs';
import {prepareResume,runResume} from './resume.mjs';
import {readRecent} from '../ui/history.mjs';

const scope={workspace:'test',run:'sales'};
const prompt='Join the two rows in order.\n【left】\nleft 2 3\n【right】\nright 4 5';
const task={...scope,text:prompt,pair:true,count:2,parallel:true};
const branches=[{step:'left',brief:'sum A',from:'【left】',until:'【right】',count:2},
  {step:'right',brief:'sum B',from:'【right】',count:2}];
const req={...scope,text:prompt,branches};
const current={...scope,inputVersion:1};
const preview={...current,resume:'preview',maxNew:0};
const confirm=plan=>({...current,resume:'confirm',ticket:plan.ticket,maxNew:1});
const usage={input_tokens:530,cached_input_tokens:120,output_tokens:31};
const response=(step,data)=>({threadId:'thread-'+step,turnId:'turn-'+step,usage,text:JSON.stringify(data)});
const both=async({step},opts)=>{
  if(step){
    assert.equal(opts.contract.schema.properties.values.maxItems,2);
    return response(step,{values:step==='left'?[2,3]:[4,5],reason:'checked'});
  }
  const result={quote:'',reason:'matches source',decision:'accepted'};
  return response('main',{results:{left:result,right:result},final:'14'});
};
const interrupted=async(r,opts)=>{
  if(r.step==='left')return both(r,opts);
  throw Object.assign(new Error('PRIVATE runtime path'),{started:true,accepted:true,reason:'deadline',
    threadId:'thread-early',turnId:'turn-early',stage:'stopped'});
};
const never=async()=>assert.fail('unexpected new reader');

test('Quick recovery reuses both approved readers on a new aggregate only; old readers stop matching a revision',async t=>{
  const {a,open}=setup(t);
  await quickReview(a,task,{review:interrupted});
  const p=previewResume(a,scope);
  const done=await resumeQuick(a,{...scope,ticket:p.ticket,maxTurns:2},{review:both});
  assert.equal(done.status,'reviewed');
  const next={...task,run:'another',text:'reformat\n'+prompt};
  assert.equal(previewQuick(open(),next).plannedTurns,1);
  assert.equal(previewQuick(open(),{...next,text:next.text.replace('right 4','right 9')}).plannedTurns,2);
  assert.equal(previewQuick(open(),{...next,count:3}).plannedTurns,3);
  a.submit({...scope,expectedVersion:1,opId:'revision',text:'updated'});
  assert.equal(previewQuick(open(),next).plannedTurns,3);
});

for(const change of ['left','shared','unapproved'])test('MCP after a recovered pair, context change: '+change,async t=>{
  const {a,open,call}=setup(t);
  await call(req,interrupted);
  const done=await call(confirm(await call(preview)),both);
  const members=done.results.filter(r=>change!=='unapproved'||r.step==='left');
  a.reviewResults({...current,expectedSeq:done.throughSeq,opId:'checked',results:members.map(({step,ref})=>({step,ref,decision:'accepted',reason:'checked'}))});
  const before=change==='shared'?'Join the two':'left 2';
  a.submit({...scope,expectedVersion:1,opId:'delta',patches:[{before,after:before+' updated'}]});
  const again={...scope,inputVersion:2,branches,maxNew:1,reuse:true};
  if(change!=='left')return assert.rejects(call(again,never,open()),{code:'TURN_LIMIT'});
  const result=await call(again,both,open());
  assert.equal(result.newTurns,1);
  assert.equal(result.results[1].reusedFrom.ref,done.results[1].ref);
});
function setup(t){
  const home=mkdtempSync(join(tmpdir(),'ll-restore-')),db=[];
  const open=()=>{const a=new Archive(home,scope.workspace);db.push(a);return a};
  t.after(()=>{db.forEach(a=>a.close());rmSync(home,{recursive:true,force:true,maxRetries:3});});
  const a=open();
  const call=(x,review=never,db=a)=>consult(db,consultationArgs(x),{review});
  return {a,call,open,home};
}

test('MCP resumes the exact missing slice once after review of the survivor; metering and refs are preserved',async t=>{
  const {a,call,open}=setup(t);
  const first=await call(req,interrupted);
  const [left,bad]=first.results;
  assert.equal(bad.reason,'deadline');assert.equal(bad.accepted,true);assert.equal(bad.threadId,'thread-early');
  assert.doesNotMatch(JSON.stringify(first),/PRIVATE/);
  const early=await call(preview);
  a.review({...scope,opId:'ok',ref:left.ref,decision:'accepted',reason:'checked'});
  await assert.rejects(call(confirm(early)),{code:'PLAN_CHANGED'});
  const p=await call(preview);
  assert.equal(p.plannedTurns,1);assert.equal(p.throughSeq,3);assert.equal(p.priorDecision,'accepted');
  assert.equal(p.previousUsageUnknown,true);
  const gate=Promise.withResolvers(),calls=[];
  const work=call(confirm(p),async(r,o)=>{calls.push(r);await gate.promise;return both(r,o)});
  const race=await call(confirm(p),never,open());
  assert.equal(race.status,'unconfirmed');assert.equal(race.newTurns,0);
  gate.resolve();
  const r=await work;
  assert.equal(calls.length,1);assert.equal(calls[0].brief,'sum B\n\nSource material\n【right】\nright 4 5');
  assert.equal(r.status,'ready');assert.equal(r.newTurns,1);assert.equal(r.throughSeq,4);
  assert.equal(r.results[0].ref,left.ref);assert.equal(r.results[0].decision,'accepted');
  assert.deepEqual(chatReceipt(r).usage,{input:530,cached:120,output:31});
  assert.deepEqual(chatReceipt(r).recovery.previousKnownUsage,{input:530,cached:120,output:31});
  assert.equal(chatReceipt(r).recovery.previousUsageUnknown,true);
  assert.equal(a.coverage(current,4).coverage.complete,false);
  const record=a.reviewResults({...current,expectedSeq:4,opId:'result2',results:[{step:'right',ref:r.results[1].ref,decision:'accepted',reason:'checked'}]});
  assert.equal(record.coverage.complete,true);
  assert.equal((await call(confirm(p))).newTurns,0);assert.equal((await call(req)).newTurns,0);
  const journal=a.db.prepare('select * from pair_recovery').get();
  assert.deepEqual(JSON.parse(journal.initial_consult),first);assert.deepEqual(JSON.parse(journal.outcome),r);
  assert.equal((await call(preview)).plannedTurns,0);
});

test('no automatic dispatch, confirmation cannot replace original settings or remove the cap',async t=>{
  const {a,call}=setup(t);
  const initial=await call(req,interrupted);
  assert.equal((await call(req)).newTurns,0);
  const p=await call(preview);
  for(const v of [0,2,undefined])await assert.rejects(consult(a,{...confirm(p),maxNew:v},{review:never}),{code:'INVALID_ARGUMENT'});
  for(const extra of [{text:'edited'}, {branches}, {reuse:true}, {serial:false}, {ticket:undefined}]){
    await assert.rejects(consult(a,{...confirm(p),...extra},{review:never}),{code:'INVALID_ARGUMENT'});
  }
  assert.throws(()=>previewResume(a,scope),{code:'RECOVERY_UNAVAILABLE'});
  a.review({...scope,opId:'reject',ref:initial.results[0].ref,decision:'rejected',reason:'bad'});
  await assert.rejects(call(confirm(p)),{code:'RECOVERY_UNAVAILABLE'});
});

test('admission runs after consent and rolls back without consuming the recovery ticket',async t=>{
  const {a,call}=setup(t);
  await call(req,interrupted);
  let attempts=0;
  const admit=s=>{
    assert(a.db.isTransaction);
    assert.deepEqual(s,current);
    attempts++;
    a.db.exec('CREATE TABLE provisional_admission(n INTEGER)');
    throw Object.assign(new Error('busy'),{code:'BUSY'});
  };
  const p=prepareResume(a,current,{preview:true,admit});
  const input={...current,maxTurns:1,ticket:p.ticket};
  assert.throws(()=>prepareResume(a,{...input,ticket:'changed'},{admit}),{code:'PLAN_CHANGED'});
  assert.throws(()=>prepareResume(a,{...input,maxTurns:0},{admit}),{code:'TURN_LIMIT'});
  assert.equal(attempts,0);
  assert.throws(()=>prepareResume(a,input,{admit}),{code:'BUSY'});
  assert.equal(a.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='provisional_admission'").get(),undefined);
  assert.deepEqual(await call(preview),p);
  assert.equal((await call(confirm(p),both)).status,'ready');
  assert.equal(prepareResume(a,input,{admit}).replay.newTurns,0);
  assert.equal(attempts,1);
});

test('a reservation that is no longer current cannot dispatch a reader',async t=>{
  const {a,call}=setup(t);
  await call(req,interrupted);
  const p=await call(preview);
  const job=prepareResume(a,{...current,maxTurns:1,ticket:p.ticket});
  a.submit({...scope,opId:'edit',expectedVersion:1,text:'revision'});
  let calls=0;
  await assert.rejects(runResume(a,job,()=>{calls++}),{code:'PLAN_CHANGED'});
  assert.equal(calls,0);
  assert.equal((await call(confirm(p))).status,'unconfirmed');
});

test('a durable, indeterminate recovery can never be reserved again after restarting',async t=>{
  const {a,call,open}=setup(t);
  await call(req,interrupted);
  const p=await call(preview);
  prepareResume(a,{...current,maxTurns:1,ticket:p.ticket});
  for(let i=0;i<2;i++){
    const r=await call(confirm(p),never,open());assert.equal(r.newTurns,0);assert.equal(r.status,'unconfirmed');
  }
  assert.equal((await call(preview)).plannedTurns,0);
});

test('a concurrent edit blocks publication, without dropping the second call usage',async t=>{
  const {a,call,open}=setup(t);
  const original=await call(req,interrupted);
  const p=await call(preview);
  const result=await call(confirm(p),async(r,o)=>{
    open().submit({...scope,expectedVersion:1,opId:'new',text:prompt+'changed'});
    return both(r,o);
  });
  assert.equal(result.status,'stale');assert.equal(result.newTurns,1);assert.equal(result.results[1].ref,undefined);
  assert.equal(result.results[1].usage.input,530);
  assert.equal(a.lookup(scope).inputVersion,2);
  assert.equal((await call(confirm(p))).historical,true);
  assert.equal(a.db.prepare("select count(*) n from entries where kind='result'").get().n,1);
  assert.ok(original.results[0].ref);
});

test('tampered requests, source, retained values and overwritten work never reach a paid worker',async t=>{
  for(const edit of [
    a=>a.db.exec("UPDATE consult_runs SET briefs=replace(briefs,'sum B','modified')"),
    a=>a.db.exec("UPDATE entries SET body=x'6162' WHERE kind='input'"),
    a=>a.db.exec("UPDATE entries SET body=x'6162' WHERE kind='result'"),
    a=>a.checkpoint({...current,kind:'result',step:'left',opId:'replace',text:'replacement'}),
    a=>a.checkpoint({...current,kind:'result',step:'right',opId:'other',text:'manual'}),
    a=>a.db.exec("UPDATE consult_runs SET receipt=NULL"),
  ]){
    const {a,call}=setup(t);
    await call(req,interrupted);const p=await call(preview);edit(a);
    await assert.rejects(call(confirm(p)),{code:'RECOVERY_UNAVAILABLE'});
  }
});

test('Quick resumes only the missing reader plus final review, pinned to the preview and original count',async t=>{
  const {a,call,open,home}=setup(t);
  const old=await quickReview(a,task,{review:interrupted});
  assert.equal(old.status,'incomplete');assert.equal(old.reason,'partial');
  await assert.rejects(call(preview),{code:'RECOVERY_UNAVAILABLE'});
  const p=previewResume(a,scope);
  assert.equal(p.plannedTurns,2);
  const cli=spawnSync(process.execPath,[join(import.meta.dirname,'quick.mjs'),'--workspace',scope.workspace,'--resume',scope.run,'--preview'],
    {windowsHide:true,encoding:'utf8',env:{...process.env,CODEX_LEANLINK_HOME:home}});
  assert.equal(cli.status,0,cli.stderr);assert.equal(JSON.parse(cli.stdout).ticket,p.ticket);
  const options={...scope,maxTurns:2,ticket:p.ticket};
  for(const maxTurns of [0,1,3])await assert.rejects(resumeQuick(a,{...options,maxTurns},{review:never}),{code:'TURN_LIMIT'});
  const seen=[];
  const done=await resumeQuick(a,options,{review:async(r,o)=>{seen.push(r.step??'main');return both(r,o)}});
  assert.deepEqual(seen,['right','main']);assert.equal(done.newTurns,2);
  assert.equal(done.final,'14');assert.equal(done.recovery.previousUsageUnknown,true);
  assert.ok(done.coverage.complete);assert.equal(done.results[0].ref,old.results[0].ref);
  const replay=await quickReview(open(),{...task,maxTurns:0},{review:never});
  assert.equal(replay.newTurns,0);assert.equal(replay.final,'14');
  assert.equal(previewResume(a,scope).plannedTurns,0);
  assert.equal((await resumeQuick(open(),options,{review:never})).newTurns,0);
});

test('Quick partial preview binds both receipts, usage and identity before charging',async t=>{
  for(const patch of [
    "json_set(receipt,'$.workspace','other')",
    "json_set(receipt,'$.results[1].error','changed')",
    "json_set(receipt,'$.calls[0].usage.input',25)",
    "json_set(receipt,'$.newTurns',1)",
    "json_set(receipt,'$.recovery',json('{}'))",
    "json_set(receipt,'$.final','orphan')",
  ]){
    const {a}=setup(t);
    await quickReview(a,task,{review:interrupted});
    const p=previewResume(a,scope);
    a.db.exec('UPDATE quick_reviews SET receipt='+patch);
    assert.throws(()=>previewResume(a,scope),{code:'RECOVERY_UNAVAILABLE'});
    await assert.rejects(resumeQuick(a,{...p,maxTurns:2},{review:never}),{code:'RECOVERY_UNAVAILABLE'});
  }
});

test('a failed main after a replaced reader remains terminal and keeps all metered history',async t=>{
  const {a,open}=setup(t);
  await quickReview(a,task,{review:interrupted});
  const p=previewResume(a,scope);
  assert.equal(p.previousUsageUnknown,true);
  assert.deepEqual(p.previousKnownUsage,{input:530,cached:120,output:31});
  const stages=[],params={...p,maxTurns:2};
  const result=await resumeQuick(a,params,{review:async(r,o)=>{
    stages.push(r.step??'main');
    if(r.step)return both(r,o);
    throw Object.assign(new Error(),{started:true,accepted:true,reason:'runtime'});
  }});
  assert.deepEqual(stages,['right','main']);
  assert.equal(result.status,'incomplete');
  assert.equal(result.final,undefined);
  assert.deepEqual(result.recovery.previousKnownUsage,p.previousKnownUsage);
  assert.equal(result.recovery.previousUsageUnknown,true);
  assert.deepEqual(result.calls.map(c=>c.usage),[p.previousKnownUsage,null]);
  assert.equal(previewResume(open(),scope).plannedTurns,0);
  const replay=await resumeQuick(open(),params,{review:never});
  assert.equal(replay.newTurns,0);
  assert.equal(replay.final,undefined);
  assert.equal((await quickReview(open(),task,{review:never})).newTurns,0);
});

for(const which of ['left','right'])test('revalidate '+which+' bytes before accepting a recovered pair',async t=>{
  const {a,open}=setup(t);
  await quickReview(a,task,{review:interrupted});
  const p=previewResume(a,scope);
  const result=await resumeQuick(a,{...p,maxTurns:2},{review:async(r,o)=>{
    if(!r.step)open().db.prepare("UPDATE entries SET body=x'6162' WHERE kind='result' AND step=?").run(which);
    return both(r,o);
  }});
  assert.equal(result.status,'incomplete');
  assert.equal(result.final,undefined);
  assert.equal(result.newTurns,2);
  assert.equal(a.coverage(current,result.throughSeq).coverage.complete,false);
  assert.equal((await resumeQuick(open(),{...p,maxTurns:2},{review:never})).newTurns,0);
});

test('reconfirming an expired or unapproved recovery never reissues its final answer',async t=>{
  for(const edit of [
    a=>a.submit({...scope,opId:'edited',text:'revision',expectedVersion:1}),
    a=>a.db.exec("UPDATE entries SET decision='rejected' WHERE target_ref IS NOT NULL"),
    a=>a.db.exec("UPDATE entries SET body=x'6162' WHERE kind='result'"),
    a=>a.db.exec("UPDATE pair_recovery SET final_quick=json_set(final_quick,'$.final','foreign')"),
    a=>a.db.exec("UPDATE quick_reviews SET receipt=json_set(receipt,'$.final','foreign')"),
    a=>a.db.exec("UPDATE entries SET body=x'6162' WHERE kind='input'"),
  ]){
    const {a,open}=setup(t);
    await quickReview(a,task,{review:interrupted});
    const params={...previewResume(a,scope),maxTurns:2};
    assert.equal((await resumeQuick(a,params,{review:both})).final,'14');
    assert.equal(readRecent(a,scope.workspace,scope.run).final,'14');
    edit(a);
    for (const r of [await resumeQuick(open(),params,{review:never}),
         await quickReview(open(),{...task,maxTurns:0},{review:never}),readRecent(a,scope.workspace,scope.run)]){
      assert.equal(r.newTurns,0);
      assert.equal(r.historical,true);
      assert.equal(r.final,undefined);
    }
  }
});

test('the last pre-submit check rejects damaged contracts without sending the main turn',async t=>{
  const {a,open}=setup(t);
  await quickReview(a,task,{review:interrupted});
  const params={...previewResume(a,scope),maxTurns:2};
  let submitted=0,checked=0;
  const result=await resumeQuick(a,params,{review:async(r,o)=>{
    if(!r.step){
      open().db.exec("UPDATE consult_runs SET briefs='{'");
      checked++;
      assert.throws(()=>o.beforeSubmit(),{code:'PLAN_CHANGED'});
      throw Object.assign(new Error(),{started:false,accepted:false,reason:'stale'});
    }
    submitted++;
    return both(r,o);
  }});
  assert.equal(checked,1);
  assert.equal(submitted,1);
  assert.equal(result.newTurns,1);
  assert.equal(result.final,undefined);
  assert.equal(result.status,'incomplete');
  assert.equal((await resumeQuick(open(),params,{review:never})).newTurns,0);
});

test('reconfirmation and history both bind the original Quick digest',async t=>{
  const {a,open}=setup(t);
  await quickReview(a,task,{review:interrupted});
  const params={...previewResume(a,scope),maxTurns:2};
  assert.equal((await resumeQuick(a,params,{review:both})).final,'14');
  a.db.exec("UPDATE quick_reviews SET digest='changed'");
  for(const r of [await resumeQuick(open(),params,{review:never}),readRecent(a,scope.workspace,scope.run)]){
    assert.equal(r.historical,true);
    assert.equal(r.final,undefined);
    assert.equal(r.newTurns,0);
  }
});

test('failed recovery is terminal, malformed vector never triggers aggregation',async t=>{
  const {a}=setup(t);
  await quickReview(a,task,{review:interrupted});
  const p=previewResume(a,scope),input={...scope,maxTurns:2,ticket:p.ticket};
  const once=await resumeQuick(a,input,{review:async r=>response(r.step,{values:[3,4,5],reason:'bad length'})});
  assert.equal(once.newTurns,1);assert.equal(once.status,'incomplete');assert.equal(once.final,undefined);
  assert.equal(once.results[1].error,'invalid_vector');
  assert.equal((await resumeQuick(a,input,{review:never})).newTurns,0);
  assert.equal((await quickReview(a,task,{review:never})).newTurns,0);
});
