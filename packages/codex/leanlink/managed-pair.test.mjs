import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Archive} from './store.mjs';
import {createManagedPair} from './managed-pair.mjs';
import {managedArgs, consultationArgs} from './tools.mjs';

const workspace='managed';
const input={summary:'Return L and R, plus sum.',left:'L stock 8',right:'R stock 9',format:'structured',
  directKeys:['L','R'],serial:true,incremental:true};
const preview={workspace,action:'preview',input};
const accept={action:'accept',content:{approve:true}};
const confirmation=p=>({workspace,action:'confirm',ticket:p.ticket,maxTurns:p.plannedTurns});

function fixture(t) {
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-pair-chat-'));
  const home=temp.path;
  const a=new Archive(home,workspace);
  t.after(()=>{a.close();temp.remove()});
  const f={a,now:0,calls:[]};
  const review=async(req,opts)=>{
    const n=f.calls.push(req.step??'main');
    if (f.unsent?.includes(n)) throw Object.assign(new Error('preflight'),{
      stage:'account',accountIssue:'transport',reason:'runtime',started:false,accepted:false});
    if(f.fail===n)throw Object.assign(new Error('offline'),{started:true,accepted:true,reason:'runtime',
      stage:'inference',telemetry:{elapsedMs:12,retries:2,debug:'private text'},threadId:'private-thread',turnId:'private-turn'});
    assert.equal(opts.beforeSubmit(),true);
    const text=req.step?JSON.stringify({answer:req.step==='L'?'[8]':'[9]',check:'private evidence',exceptions:[]}):
      JSON.stringify({L_ok:true,L_check:'8 units',L_quote:'',R_ok:!f.reject,R_check:'9 units',
        R_quote:f.reject?'stock 9':'',final:f.reject?'unverified':'{"sum":17}'});
    return {text,threadId:'private-thread-'+n,turnId:'private-turn-'+n,usage:{input_tokens:25,cached_input_tokens:3,output_tokens:8}};
  };
  review.guarded=true;
  const make=()=>createManagedPair(a,{home,review,now:()=>f.now});
  Object.assign(f,make(),{make});
  f.run=async(payload=preview)=>{
    const p=f.prepare(payload,true);
    if(p.replay)return p.replay();
    return f.prepare(confirmation(p.response),true).approved(accept);
  };
  return f;
}

test('managed parameters reject extra scope, task, schedule and budget fields',()=>{
  assert.deepEqual(managedArgs(preview),preview);
  for(const x of [
    {...preview,maxTurns:3},{...preview,run:'other'},{...preview,action:'confirm'},
    {...preview,input:{...input,model:'task controls team'}},{...preview,input:{...input,serial:1}},
    {workspace,action:'confirm',ticket:'a'.repeat(64),maxTurns:0},
    {workspace,action:'confirm',ticket:'a'.repeat(64),maxTurns:4},
    {workspace,action:'recover',run:'test',input}
  ])assert.throws(()=>managedArgs(x),{code:'INVALID_ARGUMENT'});
  // Compatibility with both one-reader recovery and a confirmed restart.
  for(const maxNew of [1,2]){
    const args={workspace,run:'old',resume:'confirm',ticket:'b'.repeat(64),inputVersion:1,maxNew};
    assert.deepEqual(consultationArgs(args),args);
  }
});

test('model-supplied input cannot authorize work, change the scope, transfer tickets or increase the budget',async t=>{
  const f=fixture(t);
  const none=f.prepare(preview,false).response;
  assert.equal(none.confirmation,'unavailable');
  assert.equal(none.ticket,undefined);assert.equal(none.newTurns,0);
  assert.match(none.message,/PairFlow/);
  const p=f.prepare(preview,true).response;
  assert.equal(p.plannedTurns,3);assert.equal(p.newTurns,0);
  assert(p.estimatedTokens>0);
  assert.equal(f.a.run(workspace,p.run),undefined);
  const confirm=confirmation(p);
  assert.throws(()=>f.make().prepare(confirm,true),{code:'PLAN_CHANGED'});
  assert.throws(()=>f.prepare({...confirm,workspace:'wrong'},true),{code:'SCOPE_MISMATCH'});
  assert.throws(()=>f.prepare({...confirm,maxTurns:2},true),{code:'TURN_LIMIT'});
  const q=f.prepare(confirm,true);
  assert.equal(q.form.requestedSchema.properties.approve.default,false);
  assert.equal(q.approved({action:'accept',content:{approve:'true'}}).status,'cancelled');
  assert.throws(()=>q.approved(accept),{code:'PLAN_CHANGED'});
  assert.throws(()=>f.prepare(confirm,true),{code:'PLAN_CHANGED'});
  const r=confirmation(f.prepare(preview,true).response);
  f.now+=600001;
  assert.throws(()=>f.prepare(r,true),{code:'PLAN_CHANGED'});
  const controller=new AbortController();controller.abort();
  await assert.rejects(f.prepare(confirmation(f.prepare(preview,true).response),true).approved(accept,controller.signal),{name:'AbortError'});
  assert.equal(f.calls.length,0);
});

test('typed managed review delivers once, seals direct fields, reuses approvals and withholds stale replays',async t=>{
  const f=fixture(t);
  const r=await f.run();
  assert.equal(r.deliverable,true);
  assert.equal(r.newTurns,3);
  assert.deepEqual(JSON.parse(r.final),{L:[8],R:[9],sum:17});
  assert.deepEqual(r.copiedKeys,['L','R']);
  assert.deepEqual(r.usage,{input:75,cached:9,output:24});
  assert.doesNotMatch(JSON.stringify(r),/private|threadId|turnId|ticket/);
  const replay=await f.prepare(preview,false).replay();
  assert.equal(replay.newTurns,0);assert.equal(replay.final,r.final);
  assert.deepEqual(replay.originalUsage,r.usage);
  const revision={...preview,input:{...input,summary:'Amount including both JSON fields'}};
  const p=f.prepare(revision,true).response;
  assert.deepEqual(p.reusedSteps,['L','R']);assert.equal(p.plannedTurns,1);
  const result=await f.prepare(confirmation(p),true).approved(accept);
  assert(result.deliverable);
  assert.deepEqual(f.calls,['L','R','main','main']);
  f.a.submit({workspace,run:r.run,opId:'withdraw',expectedVersion:1,text:'new input'});
  const stale=await f.prepare(preview,true).replay();
  assert.equal(stale.historical,true);assert.equal(stale.deliverable,false);assert.equal(stale.final,undefined);
});

test('changed reuse after preview is never an invitation to spend more',async t=>{
  const f=fixture(t);
  const r=await f.run();
  const p=f.prepare({...preview,input:{...input,summary:'revision'}},true).response;
  assert.equal(p.plannedTurns,1);
  const job=f.prepare(confirmation(p),true);
  f.a.submit({workspace,run:r.run,opId:'withdraw',expectedVersion:1,text:'new input'});
  await assert.rejects(job.approved(accept),e=>['TURN_LIMIT','PLAN_CHANGED'].includes(e.code));
  assert.deepEqual(f.calls,['L','R','main']);
});

test('unknown usage needs a new explicit recovery form and the original branch is kept',async t=>{
  const f=fixture(t);f.fail=2;
  const r=await f.run();
  assert.equal(r.deliverable,false);assert.equal(r.usage,null);
  assert.deepEqual(r.unknownUsageSteps,['R']);
  assert.deepEqual(r.failure.telemetry,{elapsedMs:12,retries:2});
  assert.deepEqual(r.knownUsage,{input:25,cached:3,output:8});
  assert.doesNotMatch(JSON.stringify(r),/private|threadId|turnId/);
  const action={workspace,action:'recover',run:r.run};
  const plan=f.prepare(action,true).response;
  assert.equal(plan.plannedTurns,2);assert.equal(plan.previousUsageUnknown,true);
  const job=f.prepare(confirmation(plan),true);
  assert.match(job.form.message,/未知.*重复计费/);
  assert.equal(job.approved({action:'decline'}).newTurns,0);
  assert.deepEqual(f.calls,['L','R']);
  const recovered=await f.run(action);
  assert(recovered.deliverable);
  assert.equal(recovered.previousUsageUnknown,true);
  assert.equal(recovered.newTurns,2);
  assert.deepEqual(f.calls,['L','R','R','main']);
  const replay=await f.prepare(action,false).replay();
  assert.equal(replay.newTurns,0);
  assert.equal(replay.final,recovered.final);
});

test('unsubmitted restarts require exactly three fresh turns and another failed preflight can be reconfirmed',async t=>{
  const f=fixture(t);f.unsent=[1,2];
  const r=await f.run();
  const action={workspace,action:'recover',run:r.run};
  assert.equal(r.newTurns,0);
  assert.equal(r.failure.accountIssue,'transport');
  const first=f.prepare(action,true).response;
  assert.equal(first.kind,'restart');assert.equal(first.plannedTurns,3);
  assert.equal(first.previousUsageUnknown,false);
  const local=f.prepare(action,false).response;
  assert.match(local.message,/--resume .* --preview/);
  assert.equal(local.ticket,undefined);
  const job=f.prepare(confirmation(first),true);
  assert.equal((await job.approved(accept)).newTurns,0);
  assert.throws(()=>f.prepare(confirmation(first),true),{code:'PLAN_CHANGED'});
  const next=f.prepare(action,true).response;
  assert.equal(next.plannedTurns,3);
  const z=await f.prepare(confirmation(next),true).approved(accept);
  assert.equal(z.newTurns,3);
  assert.equal(z.deliverable,true);
  assert.deepEqual(f.calls,['L','L','L','R','main']);
});

test('a dispute cannot expose the unverified aggregate',async t=>{
  const f=fixture(t);f.reject=true;
  const r=await f.run();
  assert(!r.deliverable);assert.equal(r.final,undefined);
  assert.deepEqual(r.coverage.rejected,['R']);
  assert.equal(r.results.at(-1).quote,'stock 9');
  assert.doesNotMatch(JSON.stringify(r),/unverified|private/);
  const replay=await f.prepare(preview,false).replay();
  assert.equal(replay.newTurns,0);assert.equal(replay.final,undefined);
});
