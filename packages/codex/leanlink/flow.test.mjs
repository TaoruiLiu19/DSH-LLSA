import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Archive} from './store.mjs';
import {pairRoute,createPairFlow} from './flow.mjs';
import {previewQuick,quickReview} from './quick.mjs';

const workspace='flow';
const task={summary:'total',left:'red',right:'blue'};
const quick=t=>({workspace,pair:true,text:t.summary+'\n【L】\n'+t.left+'\n【R】\n'+t.right});
function setup(t){
  const tmp=mkdtempDisposableSync(join(tmpdir(),'leanlink-flow-'));
  const home=tmp.path,calls=[];
  const review=async({step,brief})=>{
    const id=calls.push({step:step??'main',brief});
    const ok={quote:'',reason:'checked',decision:'accepted'};
    return {text:step?'ok':JSON.stringify({results:{L:ok,R:ok},final:'correct'}),
      threadId:'thread-'+id,turnId:'turn-'+id,usage:{input_tokens:11,cached_input_tokens:2,output_tokens:4}};
  };
  const flow=createPairFlow({workspace,home,review});
  const dbs=[];
  const open=options=>{const a=new Archive(home,workspace,undefined,options);dbs.push(a);return a;};
  t.after(()=>{flow.close();for(const a of dbs)a.close();tmp.remove();});
  return {home,review,flow,calls,open};
}
test('one-off, fresh and already cached workflows can skip all archive and model activity',t=>{
  const {home}=setup(t);
  for(const policy of [{},{fresh:true,recurring:true},{verifiedCache:true,recurring:true}])
    assert.equal(pairRoute(policy),'native');
  assert.equal(pairRoute({recurring:true}),'archive');
  assert.equal(pairRoute({requireArchive:true,verifiedCache:true}),'archive');
  for(const policy of [{recurring:'yes'},{requireArchive:true,fresh:true}])
    assert.throws(()=>pairRoute(policy),{code:'INVALID_ARGUMENT'});
  assert.equal(existsSync(join(home,'archive')),false);
});
test('shared rules invalidate both readers and summaries only rerun the main review',async t=>{
  const {flow,calls}=setup(t);
  const one={...task,shared:'use net'};
  const p=flow.preview(one);
  assert.equal(p.plannedTurns,3);
  const first=await flow.run(one,{expected:p,maxTurns:3});
  assert.equal(first.deliverable,true);
  for(const x of calls.slice(0,2))assert.match(x.brief,/use net/);
  const next={...one,summary:'use another unit in total'};
  assert.equal(flow.preview(next).plannedTurns,1);
  assert.equal((await flow.run(next,{maxTurns:1})).newTurns,1);
  const other={...next,shared:'use gross'};
  assert.equal(flow.preview(other).plannedTurns,3);
  await assert.rejects(flow.run(other,{maxTurns:2}),{code:'TURN_LIMIT'});
  assert.equal(calls.length,4);
  const replay=await flow.run(next,{maxTurns:0});
  assert.equal(replay.deliverable,true);
  assert.equal(replay.newTurns,0);
});
test('explicit turn limits, role boundaries and workspace are checked before sending',async t=>{
  const {flow,calls}=setup(t);
  await assert.rejects(flow.run(task),{code:'INVALID_ARGUMENT'});
  for(const item of [{left:' '},{right:'x\n【extra】\ny'},{summary:'【other】'},{shared:42},{parallel:'yes'}])
    assert.throws(()=>flow.preview({...task,...item}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>createPairFlow({workspace:'../bad'}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>createPairFlow({workspace,patient:'false'}),{code:'INVALID_ARGUMENT'});
  assert.equal(calls.length,0);
});
test('patient waiting is local to a flow and preserves budgets and replay across modes',async t=>{
  const {home,review,calls}=setup(t);
  const seen=[[],[]];
  const track=i=>(req,options)=>{
    seen[i].push([req.step??'main',options?.patient]);
    return review(req,options);
  };
  const patient=createPairFlow({workspace,home,review:track(0),patient:true});
  const standard=createPairFlow({workspace,home,review:track(1)});
  try{
    await assert.rejects(patient.run(task,{maxTurns:2}),{code:'TURN_LIMIT'});
    const [a,b]=await Promise.all([
      patient.run(task,{maxTurns:3}),
      standard.run({...task,shared:'distinct',patient:true},{maxTurns:3}),
    ]);
    assert.ok(a.deliverable && b.deliverable);
    assert.deepEqual(seen[0],[['L',true],['R',true],['main',true]]);
    assert.deepEqual(seen[1],[['L',undefined],['R',undefined],['main',undefined]]);
    assert.equal((await standard.run(task,{maxTurns:0})).newTurns,0);
    assert.equal(calls.length,6);
  }finally{patient.close();standard.close();}
});
test('preview can run on a read-only connection, including a cold archive and exact replay',async t=>{
  const {open,flow}=setup(t);
  const a=open();
  const reads=()=>a.db.prepare('SELECT total_changes() AS n').get().n;
  a.db.exec('PRAGMA query_only=ON');
  const before=reads();
  assert.equal(previewQuick(a,quick(task)).plannedTurns,3);
  await flow.run(task,{maxTurns:3});
  assert.equal(previewQuick(a,quick(task)).plannedTurns,0);
  const newR=previewQuick(a,quick({...task,right:'green'}));
  assert.equal(newR.plannedTurns,2);
  assert.deepEqual(newR.reusedSteps,['L']);
  assert.equal(reads(),before);
});
test('a two-turn preview cannot silently exchange the free and paid sides',async t=>{
  const {open,flow,calls}=setup(t);
  const db=open();
  const first=await flow.run(task,{maxTurns:3});
  const target={...task,left:'yellow'};
  const expected=flow.preview(target);
  assert.deepEqual(expected.reusedSteps,['R']);
  db.submit({workspace,run:first.run,text:'revised',opId:'revision',expectedVersion:1});
  await flow.run({...target,right:'gray'},{maxTurns:3});
  const now=flow.preview(target);
  assert.equal(now.plannedTurns,expected.plannedTurns);
  assert.deepEqual(now.reusedSteps,['L']);
  await assert.rejects(flow.run(target,{maxTurns:2,expected}),{code:'PLAN_CHANGED'});
  assert.equal(calls.length,6);
  assert.equal(db.run(workspace,expected.run),undefined);
  assert.equal((await flow.run(target,{maxTurns:2,expected:now})).newTurns,2);
});
test('stale historical receipts never supply a final answer to the automatic consumer',async t=>{
  const {flow,open,calls}=setup(t);
  const first=await flow.run(task,{maxTurns:3});
  open().submit({workspace,run:first.run,expectedVersion:1,text:'revision',opId:'revision'});
  const r=await flow.run(task,{maxTurns:0});
  assert.ok(r.historical && !r.deliverable);
  assert.equal(r.final,undefined);
  assert.equal(calls.length,3);
});
test('failure to persist the final receipt rolls back decisions, never repeats a turn',async t=>{
  const {open,review,calls}=setup(t);
  const a=open();
  const result=await quickReview(a,quick(task),{review:async(req,opt)=>{
    if(!req.step)a.db.exec("CREATE TRIGGER break_receipt BEFORE UPDATE ON quick_reviews WHEN json_extract(NEW.receipt,'$.status')='reviewed' BEGIN SELECT RAISE(ABORT,'fixture'); END");
    return review(req,opt);
  }});
  assert.equal(result.status,'incomplete');
  assert.equal(a.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind='review'").get().n,0);
  assert.equal((await quickReview(a,quick(task),{review})).newTurns,0);
  assert.equal(calls.length,3);
});
test('explicit local journal mode keeps full sync and existing receipts across connections',async t=>{
  const {open,review}=setup(t);
  const a=open({localWal:true});
  assert.equal(a.db.prepare('PRAGMA synchronous').get().synchronous,2);
  assert.equal(a.db.prepare('PRAGMA busy_timeout').get().timeout,8000);
  const first=await quickReview(a,quick(task),{review});
  const b=open({localWal:true});
  const again=await quickReview(b,{...quick(task),maxTurns:0},{review});
  assert.equal(first.final,again.final);
  assert.equal(again.newTurns,0);
  assert.equal(b.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
});
test('parallel host keeps both-stage work, verified hits remove a full stage, explicit budgets win',async t=>{
  const {flow,calls,home}=setup(t);
  let count=0;
  const native=async()=>{count++;return 'host';};
  const options={native,nativeParallel:true,maxTurns:3,recurring:true};
  assert.equal(await flow.dispatch(task,{...options,verifiedCache:true}),'host');
  assert.equal(existsSync(join(home,'archive')),false);
  assert.equal(await flow.dispatch(task,options),'host');
  assert.equal(calls.length,0);
  assert.equal(await flow.dispatch(task,{...options,requireArchive:true}),'correct');
  assert.equal(calls.length,3);
  const revised={...task,right:'another'};
  assert.equal(await flow.dispatch(revised,options),'host');
  assert.equal(await flow.dispatch({...task,summary:'only aggregate'},options),'correct');
  assert.equal(calls.length,4);
  assert.equal(await flow.dispatch(task,options),'correct');
  assert.equal(calls.length,4);
  assert.equal(await flow.dispatch(revised,{...options,maxTurns:2}),'correct');
  assert.equal(calls.length,6);
  await assert.rejects(flow.dispatch({...task,shared:'different'},{...options,maxTurns:1}),{code:'TURN_LIMIT'});
  assert.equal(count,3);
});
test('incomplete work never escalates to a second, native attempt',async t=>{
  const {home}=setup(t);
  let attempts=0;
  const flow=createPairFlow({workspace,home,review:async()=>{attempts++;throw new Error('test');}});
  try{
    const opts={recurring:true,maxTurns:3,native:()=>assert.fail('must not retry')};
    for(let i=0;i<2;i++)await assert.rejects(flow.dispatch({...task,parallel:false},opts),{code:'NOT_APPROVED'});
    assert.equal(attempts,1);
  }finally{flow.close();}
});
