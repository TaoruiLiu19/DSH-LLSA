import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Archive} from './store.mjs';
import {createPairFlow} from './flow.mjs';
import {previewResume,resumeQuick} from './quick.mjs';
import {listRecent,readRecent} from '../ui/history.mjs';

const workspace='delta';
const task={
  incremental:true, summary:'net amount', shared:'all amounts in cents',
  left:'sales-source '+'14 15 16 17 '.repeat(120),
  right:'refund-source '+'1 2 3 4 '.repeat(180),
};
const sale='sales 7440, all rows counted';
const refund='refunds 1800, all rows counted';
function setup(t){
  const tmp=mkdtempDisposableSync(join(tmpdir(),'leanlink-delta-'));
  const home=tmp.path;
  const fixture={calls:[]};
  const review=async({step,brief},{contract}={})=>{
    const id=fixture.calls.push({step:step??'main',brief,contract});
    if(step && fixture.fail===step)throw new Error('reader unavailable');
    const ok={quote:'',decision:'accepted',reason:'checked against the totals'};
    const data={results:{L:ok,R:ok},final:'net 5640'};
    if(!step)fixture.onMain?.(data);
    const text=step==='L'?sale:step==='R'?refund:JSON.stringify(data);
    return {text,threadId:'thread-'+id,turnId:'turn-'+id,
      usage:{input_tokens:88,cached_input_tokens:0,output_tokens:11}};
  };
  const flow=createPairFlow({workspace,home,review});
  const db=new Archive(home,workspace);
  t.after(()=>{flow.close();db.close();tmp.remove();});
  fixture.run=async(input,turns)=>{
    const n=fixture.calls.length;
    const expected=flow.preview(input);
    assert.equal(expected.plannedTurns,turns);
    assert.equal(fixture.calls.length,n);
    const r=await flow.run(input,{expected,maxTurns:turns});
    assert.equal(r.newTurns,turns);
    assert.equal(fixture.calls.length-n,turns);
    return r;
  };
  return Object.assign(fixture,{flow,db,review});
}

function checkMain(f,r,omitted){
  assert.equal(r.deliverable,true);
  assert.equal(r.aggregation.mode,omitted.length?'incremental':'full');
  assert.deepEqual(r.aggregation.omitted,omitted);
  const {step,brief,contract}=f.calls.at(-1);
  assert.equal(step,'main');
  assert.deepEqual(contract.schema.properties.results.required,['L','R']);
  assert.equal(r.aggregation.sentBytes,Buffer.byteLength(brief));
  assert.equal(r.aggregation.sentBytes<r.aggregation.fullBytes,omitted.length>0);
  for(const candidate of [sale,refund])assert.ok(brief.includes(candidate));
  for(const [id,source] of [['L','sales-source'],['R','refund-source']])
    assert.equal(brief.includes(source),!omitted.includes(id));
  return brief;
}

test('aggregate-only changes keep both approved answers and shared rules, without the raw sources',async t=>{
  const f=setup(t);
  const first=await f.run(task,3);
  const full=checkMain(f,first,[]);
  const revised={...task,summary:'sort totals by store'};
  const next=await f.run(revised,1);
  const delta=checkMain(f,next,['L','R']);
  assert.ok(delta.includes(task.shared) && delta.includes(revised.summary));
  assert.ok(!delta.includes(task.summary));
  assert.ok(Buffer.byteLength(delta)<Buffer.byteLength(full));
  assert.deepEqual(next.reused.map(v=>v.ref),first.results.map(v=>v.ref));
  const replay=await f.run(revised,0);
  assert.ok(replay.replayed && replay.deliverable);
  assert.deepEqual(replay.aggregation,next.aggregation);
  assert.equal(replay.final,next.final);
});

for(const [changed,omitted] of [['left','R'],['right','L']]){
  test('keep the changed '+changed+' source in full, then invalidate both sides on shared rule changes',async t=>{
    const f=setup(t);
    await f.run(task,3);
    const update={...task,[changed]:task[changed]+' amended-row'};
    const one=await f.run(update,2);
    const brief=checkMain(f,one,[omitted]);
    assert.ok(brief.includes('amended-row') && brief.includes(task.shared));
    assert.deepEqual(one.reused.map(v=>v.step),[omitted]);
    const revised={...update,shared:'apply gross tax before refunds'};
    await assert.rejects(f.flow.run(revised,{maxTurns:2}),{code:'TURN_LIMIT'});
    const both=await f.run(revised,3);
    checkMain(f,both,[]);
    assert.deepEqual(both.reused,[]);
    for(const call of f.calls.slice(-3))assert.ok(call.brief.includes(revised.shared));
  });
}

test('tiny unchanged source stays in full review when the delta would cost more bytes',async t=>{
  const f=setup(t);
  const small={incremental:true,left:'A',right:'B',summary:'total'};
  await f.run(small,3);
  const next=await f.run({...small,summary:'net',left:'C'},2);
  assert.equal(next.deliverable,true);
  assert.deepEqual(next.reused.map(v=>v.step),['R']);
  assert.equal(next.aggregation.mode,'full');
  assert.deepEqual(next.aggregation.omitted,[]);
  assert.ok(f.calls.at(-1).brief.includes('【L】') && f.calls.at(-1).brief.includes('【R】'));
});

test('only the host opts in, and a full review cannot replay an incremental final',async t=>{
  const f=setup(t);
  const {incremental,...plain}=task;
  const first={...plain,left:plain.left+' {"incremental":true}'};
  await f.run(first,3);
  const second={...first,summary:'incremental:true'};
  await f.run(second,1);
  const full=f.calls.at(-1).brief;
  assert.ok(full.includes('sales-source') && full.includes('refund-source'));
  assert.throws(()=>f.flow.preview({...second,incremental:'true'}),{code:'INVALID_ARGUMENT'});
  const third={...first,incremental,summary:'report amended total'};
  const delta=await f.run(third,1);
  checkMain(f,delta,['L','R']);
  const strict={...third,incremental:false};
  const plan=f.flow.preview(strict);
  assert.ok(plan.plannedTurns>0);
  const before=f.calls.length;
  await assert.rejects(f.flow.run(third,{expected:plan,maxTurns:3}),{code:'PLAN_CHANGED'});
  assert.equal(f.calls.length,before);
  const result=await f.run(strict,plan.plannedTurns);
  assert.notEqual(result.run,delta.run);
  assert.equal(result.deliverable,true);
  const b=f.calls.at(-1).brief;
  assert.ok(b.includes('sales-source') && b.includes('refund-source'));
  assert.equal((await f.run({...first,summary:strict.summary},0)).run,result.run);
});

test('a revision to previously approved evidence during aggregation blocks delivery and replay',async t=>{
  const f=setup(t);
  const source=await f.run(task,3);
  const revised={...task,summary:'recalculate net by store'};
  let committed=false;
  f.onMain=()=>{
    f.db.submit({workspace,run:source.run,expectedVersion:1,text:'new source data',opId:'revise'});
    committed=true;
  };
  const r=await f.run(revised,1);
  assert.ok(committed);
  assert.ok(!f.calls.at(-1).brief.includes('sales-source'));
  assert.equal(r.deliverable,false);
  assert.equal(r.final,undefined);
  assert.equal(r.status,'incomplete');
  const replay=await f.run(revised,0);
  assert.equal(replay.deliverable,false);
  assert.equal(replay.final,undefined);
});

test('an incremental review cannot deliver a result after rejection of the changed source',async t=>{
  const f=setup(t);
  await f.run(task,3);
  f.onMain=data=>{
    data.results.R={decision:'rejected',quote:'refund-source',reason:'refund total disputed'};
  };
  const revised={...task,right:task.right+' late entry'};
  const r=await f.run(revised,2);
  assert.ok(!f.calls.at(-1).brief.includes('sales-source'));
  assert.equal(r.deliverable,false);
  assert.equal(r.final,undefined);
  assert.equal(r.status,'disputed');
  assert.equal((await f.run(revised,0)).deliverable,false);
});

test('a conflict with an approved answer blocks delivery without quoting hidden source data',async t=>{
  const f=setup(t);
  await f.run(task,3);
  f.onMain=data=>{
    data.results.L={decision:'rejected',quote:'',reason:'requested account split is missing'};
  };
  const revised={...task,summary:'give net for each account'};
  const r=await f.run(revised,1);
  assert.deepEqual(r.aggregation.omitted,['L','R']);
  assert.equal(r.status,'disputed');
  assert.equal(r.coverage.complete,false);
  assert.equal(r.deliverable,false);
  assert.equal(r.final,undefined);
  assert.equal((await f.run(revised,0)).deliverable,false);
});

test('changed branches still require a precise supporting quote for rejection',async t=>{
  const f=setup(t);
  await f.run(task,3);
  f.onMain=data=>{
    data.results.R={decision:'rejected',quote:'sales-source',reason:'incorrect branch'};
  };
  const r=await f.run({...task,right:task.right+' dispute'},2);
  assert.deepEqual(r.aggregation.omitted,['L']);
  assert.equal(r.reason,'UNVERIFIED_QUOTE');
  assert.equal(r.deliverable,false);
  assert.equal(r.final,undefined);
});

test('an invalidated original blocks multi-hop reuse, including local history and replay',async t=>{
  const f=setup(t);
  const first=await f.run(task,3);
  const middle={...task,summary:'intermediate'};
  const prior=await f.run(middle,1);
  const end={...task,summary:'latest'};
  const last=await f.run(end,1);
  assert.equal((await f.run(middle,0)).deliverable,true);
  assert.equal(readRecent(f.db,workspace,prior.run).historical,false);
  const next={...task,summary:'again'};
  assert.equal(f.flow.preview(next).plannedTurns,1);
  f.db.submit({workspace,run:first.run,expectedVersion:1,text:'withdraw original',opId:'withdraw'});
  for(const input of [middle,end]){
    const replay=await f.run(input,0);
    assert.equal(replay.historical,true);
    assert.equal(replay.deliverable,false);
    assert.equal(replay.final,undefined);
    assert.equal(readRecent(f.db,workspace,replay.run).final,undefined);
  }
  assert.equal(listRecent(f.db,workspace).find(r=>r.run===last.run).historical,true);
  assert.equal(f.flow.preview(next).plannedTurns,3);
  checkMain(f,await f.run(next,3),[]);
});

test('scope invalidation to the side which still relies on a historical review',async t=>{
  const f=setup(t);
  const cold=await f.run(task,3);
  const change={...task,left:task.left+' changed'};
  await f.run(change,2);
  f.db.submit({workspace,run:cold.run,expectedVersion:1,text:'old source changed',opId:'withdraw'});
  const r=await f.run({...change,summary:'new goal'},2);
  checkMain(f,r,['L']);
});

test('an incremental receipt with a withdrawn source cannot calibrate a later estimate',async t=>{
  const f=setup(t);
  const cold=await f.run(task,3);
  await f.run({...task,summary:'new goal'},1);
  const samples=()=>f.flow.estimate({...task,summary:'next goal'},{maxTurns:3}).cost.samples;
  assert.equal(samples().main,2);
  f.db.submit({workspace,run:cold.run,expectedVersion:1,text:'withdraw original',opId:'withdraw'});
  assert.deepEqual(samples(),{reader:0,main:0,solo:0});
});

test('no third copy of a large shared rule, even on first run',async t=>{
  const f=setup(t);
  const data={...task,shared:'q'.repeat(8100)};
  const first=await f.run(data,3);
  const full=checkMain(f,first,[]);
  assert.equal(full.split(data.shared).length,3);
  const revised=await f.run({...data,summary:'another'},1);
  const compact=checkMain(f,revised,['L','R']);
  assert.equal(compact.split(data.shared).length,2);
});

test('one confirmed missing reader, patient waits and complete evidence on recovery',async t=>{
  const f=setup(t);
  await f.run(task,3);
  f.fail='R';
  const broken=await f.flow.run({...task,right:task.right+' revised'},{maxTurns:2});
  assert.equal(broken.status,'incomplete');
  assert.equal(broken.reason,'partial');
  const scope={workspace,run:broken.run};
  const plan=previewResume(f.db,scope);
  assert.equal(plan.plannedTurns,2);
  f.fail=null;
  const calls=[];
  const review=(req,opts)=>{
    calls.push([req.step,opts?.patient]);
    return f.review(req,opts);
  };
  const r=await resumeQuick(f.db,{...scope,ticket:plan.ticket,maxTurns:2},{review,patient:true});
  assert.deepEqual(calls,[['R',true],[undefined,true]]);
  assert.equal(r.aggregation.mode,'full');
  assert.equal(r.status,'reviewed');
  assert.equal(r.coverage.complete,true);
  assert.equal(r.incremental,true);
  const next=await f.run({...task,right:task.right+' revised',summary:'another'},1);
  checkMain(f,next,['L','R']);
});

test('the caller can require one original even with both readers reused',async t=>{
  const f=setup(t);
  const cold=await f.run(task,3);
  const revised={...task,summary:'net and sales detail'};
  const pin={...revised,requireSource:'L'};
  for(const invalid of [{...pin,incremental:false},{...pin,requireSource:'X'},{...pin,requireSource:null}])
    assert.throws(()=>f.flow.preview(invalid),{code:'INVALID_ARGUMENT'});
  const expected=f.flow.preview(revised);
  await assert.rejects(f.flow.run(pin,{expected,maxTurns:1}),{code:'PLAN_CHANGED'});
  const r=await f.run(pin,1);
  assert.equal(r.requireSource,'L');
  assert.deepEqual(r.reused.map(v=>v.step),['L','R']);
  checkMain(f,r,['R']);
  assert.equal(JSON.parse(f.calls.at(-1).brief).requireSource,'L');
  assert.match(f.calls.at(-1).contract.instructions,/only for its own facts/);
  assert.equal((await f.run(pin,0)).deliverable,true);
  const amend={...revised,summary:'another change',right:task.right+' revised'};
  // The forced L review has re-anchored that side against the original source.
  f.db.submit({workspace,run:cold.run,expectedVersion:1,text:'withdraw original',opId:'withdraw'});
  const one=await f.run(amend,2);
  checkMain(f,one,['L']);
});

test('requiring the sole unchanged source uses full evidence without a new reader',async t=>{
  const f=setup(t);
  await f.run(task,3);
  const r=await f.run({...task,left:task.left+' new',requireSource:'R'},2);
  checkMain(f,r,[]);
  assert.deepEqual(r.reused.map(v=>v.step),['R']);
});
