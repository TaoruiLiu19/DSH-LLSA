import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Archive } from './store.mjs';
import { consult } from './consult.mjs';
import { consultationArgs, invoke, findTool } from './tools.mjs';
import { quickReview } from './quick.mjs';

const text='sum\n【a】\nvalue=01\n【b】\nvalue=02';
const revised=text.replace('01','03');
const flags={workspace:'w',pair:true};
function rig(t) {
  const root=mkdtempSync(join(tmpdir(),'reader-test-'));
  const dbs=[],calls=[];
  const open=()=>{const db=new Archive(root);dbs.push(db);return db;};
  const a=open();
  t.after(()=>{for(const db of dbs) db.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const fake=async r=>{
    const n=calls.push(r.step??'main');
    const usage={input_tokens:2,cached_input_tokens:1,output_tokens:4};
    let value=r.brief;
    if(!r.step){
      const {task,candidates}=JSON.parse(r.brief);
      const answers=candidates.map(c=>Number(c.text));
      value=JSON.stringify({final:String(answers[0]+answers[1]),results:Object.fromEntries(candidates.map(c=>[c.step,{
        decision:task.startsWith('reject')&&c.step==='b'?'rejected':'accepted',
        reason:'verify',quote:c.step==='b'?'value=02':'',
      }]))});
    }else value=r.brief.match(/value=(\d+)/)[1];
    return {usage,threadId:'th-'+n,turnId:'turn-'+n,text:value};
  };
  const go=(body,opts={},db=a,review=fake)=>quickReview(db,{...flags,text:body,...opts},{review});
  return {a,go,open,calls,fake};
}

test('a one-section delta costs one reader plus full review, with fresh refs and zero-cost replay',async t=>{
  const {go,calls,open}=rig(t);
  const initial=await go(text);
  assert.equal(initial.newTurns,3);
  const db=open();
  const r=await go(revised,{maxTurns:2},db);
  assert.deepEqual(calls,['a','b','main','a','main']);
  assert.equal(r.newTurns,2);
  assert.equal(r.final,'5');
  assert.equal(r.results[1].text,'02');
  assert.notEqual(r.results[1].ref,initial.results[1].ref);
  assert.deepEqual(r.reused,[{step:'b',run:initial.run,inputVersion:1,ref:initial.results[1].ref}]);
  assert.equal(db.lookup({workspace:'w',run:r.run}).entries.length,5);
  const third=await go('updated '+revised,{maxTurns:1});
  assert.equal(third.newTurns,1);
  assert.equal(third.reused.length,2);
  const last=await go('updated '+revised,{maxTurns:0},open());
  assert.equal(last.newTurns,0);
  assert.equal(last.replayed,true);
  assert.deepEqual(last.results,third.results);
  assert.equal(calls.length,6);
});

test('a miss never charges, reserves an input or falls back to full spend',async t=>{
  const {go,calls,a}=rig(t);
  for(const maxTurns of [0,1,2]){
    await assert.rejects(go(text,{run:'fixed',maxTurns}),{code:'TURN_LIMIT'});
    assert.equal(a.run('w','fixed'),undefined);
  }
  assert.equal(calls.length,0);
  const r=await go(text,{run:'fixed',maxTurns:3});
  assert.equal(r.newTurns,3);
  await assert.rejects(go(revised,{maxTurns:1}),{code:'TURN_LIMIT'});
  await assert.rejects(go(revised,{maxTurns:2,workspace:'other'}),{code:'TURN_LIMIT'});
  await assert.rejects(go(revised,{maxTurns:2,reuse:false}),{code:'TURN_LIMIT'});
  assert.equal(calls.length,3);
  assert.equal((await go(revised,{reuse:false})).newTurns,3);
});

test('a cached reader never defeats the disputed aggregate guard even with only one live call',async t=>{
  const {go,calls}=rig(t);
  await go(text);
  const bad=await go('reject '+text,{maxTurns:1});
  assert.equal(bad.status,'disputed');
  assert.equal(bad.final,undefined);
  assert.equal(bad.newTurns,1);
  await assert.rejects(go('retry '+text,{maxTurns:2}),{code:'TURN_LIMIT'});
  assert.equal(calls.length,4);
});

test('revised, tampered or unconfirmed old jobs cannot supply paid-turn savings',async t=>{
  for(const action of ['revise','tamper','unconfirmed']){
    const {go,a,calls}=rig(t);
    const {run,results}=await go(text);
    if(action==='revise')a.submit({workspace:'w',run,opId:'update',text:'changed',expectedVersion:1});
    if(action==='unconfirmed')a.db.exec('UPDATE quick_reviews SET receipt=NULL');
    if(action==='tamper')a.db.prepare('UPDATE entries SET body=? WHERE ref=?').run(Buffer.from('09'),results[1].ref);
    await assert.rejects(go(revised,{maxTurns:2}),{code:action==='tamper'?'ARCHIVE_INTEGRITY':'TURN_LIMIT'});
    assert.equal(calls.length,3);
  }
});

test('a source revised during a live reader prevents promotion or another turn',async t=>{
  const {go,open,calls,fake}=rig(t);
  const first=await go(text);
  const other=open();
  const changed=await go(revised,{},undefined,async r=>{
    other.submit({workspace:'w',run:first.run,expectedVersion:1,opId:'update',text:'changed'});
    return fake(r);
  });
  assert.equal(changed.status,'incomplete');
  assert.equal(changed.reason,'stale');
  assert.equal(calls.length,4);
});

const scope={workspace:'w',run:'thread'};
const branches=[{step:'a',brief:'read',from:'【a】',until:'【b】'},{step:'b',brief:'read',from:'【b】'}];
async function seed(t) {
  const {a,calls,fake}=rig(t);
  const run=args=>consult(a,consultationArgs({...scope,branches,...args}),{review:fake});
  const r=await run({text});
  invoke(a,findTool('leanlink_review_results'),{...scope,opId:'ok',inputVersion:1,expectedSeq:r.throughSeq,
    results:r.results.map(({step,ref})=>({step,ref,decision:'accepted',reason:'checked'}))});
  const change=(before,after)=>invoke(a,findTool('leanlink_submit'),{...scope,expectedVersion:1,opId:'delta',patches:[{before,after}]});
  return {a,calls,run,change};
}

test('MCP keeps reuse explicit and bound to the run, revision, instruction, effort and model',async t=>{
  const {calls,run,change}=await seed(t);
  change('01','03');
  await assert.rejects(run({reuse:true,run:'fresh',text:revised,maxNew:1}),{code:'TURN_LIMIT'});
  for(const overrides of [{},
    ...[{effort:'high'},{model:'different'},{brief:'check again'}].map(values=>({reuse:true,branches:[branches[0],{...branches[1],...values}]}))]){
    await assert.rejects(run({inputVersion:2,maxNew:1,...overrides}),{code:'TURN_LIMIT'});
  }
  const r=await run({inputVersion:2,maxNew:1,reuse:true});
  assert.deepEqual(calls,['a','b','a']);
  assert.equal(r.results[1].reusedFrom.inputVersion,1);
  assert.equal(r.newTurns,1);
  assert.equal((await run({inputVersion:2,reuse:true})).newTurns,0);
});

test('unassigned shared context changes invalidate both chat readers',async t=>{
  const {calls,change,run}=await seed(t);
  change('sum','subtract');
  await assert.rejects(run({inputVersion:2,maxNew:1,reuse:true}),{code:'TURN_LIMIT'});
  assert.deepEqual(calls,['a','b']);
  assert.equal((await run({inputVersion:2,reuse:true})).newTurns,2);
});
