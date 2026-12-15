import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {Archive} from './store.mjs';
import {createPairFlow} from './flow.mjs';
import {quickReview} from './quick.mjs';
import {readRecent} from '../ui/history.mjs';
import {restoreBrief} from './context-dedupe.mjs';

const json=JSON.stringify;
const hash=s=>createHash('sha256').update(s).digest('hex');
const workspace='guard-tests';
const input={summary:'Return JSON with L, R and sum.',left:'Left stock 17',right:'Right stock 6',
  parallel:false,structured:true,directKeys:['L','R']};
const good={L_ok:true,L_check:'stock=17',L_quote:'',R_ok:true,R_check:'stock=6',R_quote:'',final:'{"sum":23}'};
const output={L:{stock:17},R:[6],sum:23};
function fixture(t){
  const dir=mkdtempDisposableSync(join(tmpdir(),'llsa-guard-'));
  const db=new Archive(dir.path,workspace);
  const f={a:db,calls:[],db:db.db,answer:{L:'{"stock":17}',R:'[6]'}};
  const review=async(req,opts)=>{
    const id=f.calls.push({step:req.step,brief:req.brief,contract:opts.contract});
    if(f.fail===id)throw Object.assign(new Error('test failure'),{reason:'runtime',started:true});
    let text;
    if(req.step){
      const answer=f.answer[req.step];
      text=req.structured?json({answer,check:'row checked',exceptions:f.exceptions??[]}):answer;
    }else{
      f.admission?.();
      if(!opts.beforeSubmit())throw Object.assign(new Error('stale'),{started:false});
      f.edit?.();
      text=f.main??json(good);
    }
    return {threadId:'th'+id,turnId:'tu'+id,text,usage:{input_tokens:19,output_tokens:5,cached_input_tokens:0}};
  };
  review.guarded=true;
  const flow=createPairFlow({workspace,home:dir.path,review});
  t.after(()=>{flow.close();db.close();dir.remove();});
  return Object.assign(f,{flow,review,run:(task=input,maxTurns=3)=>flow.run(task,{maxTurns})});
}
test('typed fields are internal, approved values are assembled once, versioned and replayed without calls',async t=>{
  const f=fixture(t), plan=f.flow.preview(input);
  assert.deepEqual(plan.directKeys,['L','R']);
  const orig=await f.flow.run(input,{maxTurns:3,expected:plan});
  assert.equal(orig.reviewProtocol,'guard-v1');
  assert.equal(orig.deliverable,true);
  assert.deepEqual(JSON.parse(orig.final),output);
  assert.deepEqual(orig.copiedKeys,['L','R']);
  assert.match(orig.binding.evidence,/^[a-f0-9]{64}$/u);
  const {contract}=f.calls[2];
  assert.match(contract.instructions,/Host copies verified L,R/);
  assert.deepEqual(contract.schema.required,Object.keys(good));
  assert.equal(JSON.parse(orig.results[0].text).answer,'{"stock":17}');
  assert.equal(readRecent(f.a,workspace,orig.run).final,orig.final);
  assert.equal((await f.run({...input,directKeys:['R','L']},0)).final,orig.final);
  assert.equal((await f.run({...input,structured:'auto'},0)).newTurns,0);
  for(const keys of [undefined,['L']]){
    const task={...input,directKeys:keys};
    assert.notEqual(f.flow.preview(task).digest,plan.digest);
    await assert.rejects(f.flow.run(task,{expected:plan,maxTurns:3}),{code:'PLAN_CHANGED'});
  }
  assert.equal(f.calls.length,3);
});

test('direct fields require an explicit host contract; exceptions disable the entire copy before submission',async t=>{
  const f=fixture(t);
  f.exceptions=['ambiguous'];
  f.main=json({...good,final:json(output)});
  const r=await f.run();
  assert(r.deliverable);assert.deepEqual(r.copiedKeys,[]);
  assert.doesNotMatch(f.calls.at(-1).contract.instructions,/Host copies/);
  assert.deepEqual(JSON.parse(r.final),output);
  for(const keys of [[],['L','L'],['X'],'L',null])
    assert.throws(()=>f.flow.preview({...input,directKeys:keys}),{code:'INVALID_ARGUMENT'});
  const plain=await f.run({...input,summary:'directKeys: ["L","R"]',structured:false,directKeys:undefined});
  assert(plain.deliverable);assert.equal(plain.copiedKeys,undefined);
  assert.doesNotMatch(f.calls.at(-1).contract.instructions,/Host copies/);
});

test('colliding final rolls back both decisions and never retries or returns a partial approval',async t=>{
  const f=fixture(t);
  f.main=json({...good,final:'{"\\u004c":{"stock":1},"sum":23}'});
  const r=await f.run();
  assert.equal(r.reason,'INVALID_STRUCTURE');
  assert(!r.deliverable && !r.final);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM entries WHERE kind='review'").get().n,0);
  assert.equal((await f.run(input,0)).newTurns,0);
  assert.equal(f.calls.length,3);
});

test('the copy path never bypasses a rejection or a cross-branch quote',async t=>{
  for(const [quote,status]of [['Right stock 6','disputed'],['Left stock 17','incomplete']]){
    const f=fixture(t);
    f.main=json({...good,R_ok:false,R_quote:quote,R_check:'R value conflicted',final:'not a JSON object'});
    const r=await f.run();
    assert.equal(r.status,status);assert(!r.final && !r.deliverable);
    assert.deepEqual(r.copiedKeys,[]);
    if(status==='disputed')assert.deepEqual(r.coverage.rejected,['R']);
    else assert.equal(r.reason,'UNVERIFIED_QUOTE');
  }
});

function replaceBody(db){
  const body=Buffer.from(json({answer:'{"stock":18}',check:'row checked',exceptions:[]}));
  db.prepare("UPDATE entries SET body=?,digest=?,byte_count=? WHERE kind='result' AND step='L'").run(body,hash(body),body.length);
}
for(const phase of ['admission','edit'])test('same-sequence content substitution blocked at '+phase,async t=>{
  const f=fixture(t);
  f[phase]=()=>replaceBody(f.db);
  const r=await f.run();
  assert(!r.deliverable && !r.final);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind='review'").get().n,0);
  assert.equal((await f.run(input,0)).newTurns,0);
  assert.equal(f.calls.length,3);
});

for(const [name,change] of [
  ['candidate bytes',replaceBody],
  ['approval reason',db=>db.exec("UPDATE entries SET reason='other' WHERE kind='review'")],
  ['input bytes',db=>db.exec("UPDATE entries SET body=x'6162' WHERE kind='input'")],
  ['consult metadata',db=>db.exec("UPDATE consult_runs SET receipt=json_set(receipt,'$.newTurns',99)")],
  ['aggregate and binding downgrade',db=>db.exec("UPDATE quick_reviews SET receipt=json_remove(json_set(receipt,'$.final','forged'),'$.binding')")],
  ['independent commitment',db=>db.exec('DELETE FROM review_bindings')],
  ['stripped pair markers',db=>db.exec("UPDATE quick_reviews SET receipt=json_remove(receipt,'$.pair','$.binding','$.reviewProtocol','$.directKeys','$.copiedKeys')")],
])test('replay, UI and reuse refuse mismatched '+name,async t=>{
  const f=fixture(t),r=await f.run();
  assert.equal(r.deliverable,true);
  change(f.db);
  const replay=await f.run(input,0);
  assert(replay.historical&&!replay.deliverable);
  assert.equal(replay.final,undefined);
  assert.equal(readRecent(f.a,workspace,r.run).final,undefined);
  const preview=()=>f.flow.preview({...input,summary:'revision'});
  if(name==='candidate bytes'||name==='input bytes')assert.throws(preview,{code:'ARCHIVE_INTEGRITY'});
  else assert.equal(preview().plannedTurns,3);
  assert.equal(f.calls.length,3);
});

test('an incomplete raw receipt cannot smuggle a final answer into a zero-call replay',async t=>{
  const f=fixture(t);
  const task={workspace,pair:true,text:'goal\n【L】\nleft\n【R】\nright'};
  await quickReview(f.a,task,{review:f.review});
  f.db.exec("UPDATE quick_reviews SET receipt=json_set(receipt,'$.status','incomplete','$.final','unapproved')");
  const replay=await quickReview(f.a,{...task,maxTurns:0},{review:f.review});
  assert.equal(replay.status,'incomplete');
  assert.equal(replay.final,undefined);
  assert.equal(f.calls.length,3);
});

test('invalid UTF-8 cannot alias a literal replacement character in a reviewed result',async t=>{
  const f=fixture(t), task={...input,structured:false,directKeys:undefined};
  f.answer.L='A\uFFFD';
  const r=await f.run(task);
  assert(r.deliverable);
  const damaged=Buffer.from([65,255]);
  f.db.prepare("UPDATE entries SET body=?,digest=?,byte_count=? WHERE kind='result' AND step='L'").run(damaged,hash(damaged),damaged.length);
  assert.equal((await f.run(task,0)).final,undefined);
  assert.equal(readRecent(f.a,workspace,r.run).final,undefined);
});

test('a lost reservation blocks admission even if the sequence number has not moved',async t=>{
  const f=fixture(t);let submitted=false;
  f.admission=()=>f.db.exec("UPDATE quick_reviews SET receipt='{}'");
  f.edit=()=>{submitted=true;};
  await assert.rejects(f.run(),{code:'OP_CONFLICT'});
  assert.equal(submitted,false);
});

test('legacy receipts replay only with valid local evidence; unrelated old pairs keep their job IDs',async t=>{
  const f=fixture(t),task={...input,directKeys:undefined};
  const r=await f.run(task);
  f.db.exec("DROP TABLE review_bindings; UPDATE quick_reviews SET receipt=json_remove(receipt,'$.binding','$.reviewProtocol')");
  assert.equal((await f.run(task,0)).final,r.final);
  replaceBody(f.db);
  assert.equal((await f.run(task,0)).final,undefined);
  assert.equal(f.calls.length,3);
});

test('only the host can enable direct keys, including during paid recovery',async t=>{
  for(const failed of [2,3]){
    const f=fixture(t);f.fail=failed;
    const r=await f.run();
    assert(!r.deliverable);
    const plan=f.flow.previewResume(input);
    assert.equal(plan.plannedTurns,4-failed);
    const opts={expected:plan,maxTurns:plan.plannedTurns};
    await assert.rejects(f.flow.resume({...input,directKeys:['L']},opts),{code:'PLAN_CHANGED'});
    const recovered=await f.flow.resume(input,opts);
    assert(recovered.deliverable);assert.deepEqual(JSON.parse(recovered.final),output);
    assert.equal((await f.run(input,0)).final,recovered.final);
    assert.equal((await f.flow.resume(input,opts)).final,recovered.final);
    assert.equal(f.calls.length,4);
  }
});

test('deduplication keeps source evidence, archive and forecast consistent, without a new call on replay',async t=>{
  const f=fixture(t);
  const shared=Array.from({length:35},(_,i)=>'第'+i+'条核对各自的来源，保留备注中的单位与时间。').join('\n');
  const task={...input,shared,incremental:true};
  const r=await f.run(task);
  assert(r.deliverable&&r.deduplication.savedBytes>96);
  const brief=f.calls.at(-1).brief;
  const restored=JSON.parse(restoreBrief(brief));
  assert.equal(restored.task.split('第17条').length,3);
  assert.equal(r.aggregation.sentBytes,Buffer.byteLength(brief));
  assert.equal(r.aggregation.fullBytes-r.aggregation.sentBytes,r.deduplication.savedBytes);
  assert.equal((await f.run(task,0)).final,r.final);
  const next={...task,summary:'revised',incremental:false};
  const estimate=f.flow.estimate(next,{maxTurns:1,requirePair:true});
  const rerun=await f.run(next,1);
  assert(rerun.deliverable);
  assert.equal(estimate.cost.managed.briefBytes,Buffer.byteLength(f.calls.at(-1).brief));
  assert.equal(f.calls.length,4);
});

test('incremental approval can carry a typed field, a rejected omitted step has no invented quote',async t=>{
  const f=fixture(t),task={...input,incremental:true,left:input.left+' example'.repeat(110),right:input.right+' example'.repeat(110)};
  assert((await f.run(task)).deliverable);
  const r=await f.run({...task,summary:'update'},1);
  assert.deepEqual(r.aggregation.omitted,['L','R']);
  assert.deepEqual(JSON.parse(r.final),output);
  f.main=json({...good,L_ok:false,L_check:'incompatible with new goal'});
  const disputed=await f.run({...task,summary:'dispute'},1);
  assert.equal(disputed.status,'disputed');
  assert.equal(disputed.final,undefined);
});
