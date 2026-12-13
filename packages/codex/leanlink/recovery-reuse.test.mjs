// Every paid boundary below uses a local, counted reviewer in an isolated archive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Archive } from './store.mjs';
import { consult } from './consult.mjs';
import { previewQuick, previewResume, quickReview, resumeQuick } from './quick.mjs';

const workspace='recovery-test';
const usage={input_tokens:20,cached_input_tokens:3,output_tokens:7};
const text=(l,r)=>'sum\n【L】\nvalue='+l+'\n【R】\nvalue='+r;
const pair=(l,r)=>({workspace,pair:true,count:1,text:text(l,r)});
const blocked=e=>['RECOVERY_UNAVAILABLE','PLAN_CHANGED','ARCHIVE_INTEGRITY','SCOPE_MISMATCH'].includes(e.code);
const revise=(db,run)=>db.submit({workspace,run,text:'updated',expectedVersion:1,opId:'edit'});

function setup(t){
  const dir=mkdtempDisposableSync(join(tmpdir(),'ll-recovery-reuse-'));
  const dbs=[],calls=[];
  const open=()=>{const db=new Archive(dir.path,workspace);dbs.push(db);return db;};
  const db=open();
  t.after(()=>{dbs.forEach(a=>a.close());dir.remove();});
  function reviewer({invalid,reject,timeout,before}={}){
    return async({step='main',brief,count})=>{
      const n=calls.push(step);
      if(before)await before(step);
      if(step===timeout)throw Object.assign(new Error('timeout'),{reason:'deadline',started:true});
      let answer;
      if(step==='main'){
        const {candidates}=JSON.parse(brief);
        const values=candidates.map(row=>Number(JSON.parse(row.text.split('\n')[0])));
        const results=Object.fromEntries(candidates.map(({step},i)=>[step,step===reject?
          {decision:'rejected',reason:'not supported',quote:'value='+values[i]}:
          {decision:'accepted',reason:'checked',quote:''}]));
        answer=JSON.stringify({results,final:String(values[0]+values[1])});
      }else{
        const value=Number(brief.match(/value=(\d+)/)[1]);
        answer=count===undefined?String(value):JSON.stringify({values:invalid===step?[]:[value],reason:'checked'});
      }
      return {threadId:'t'+n,turnId:'u'+n,text:answer,usage};
    };
  }
  const run=(request,options)=>quickReview(db,request,{review:reviewer(options)});
  return {db,open,calls,reviewer,run};
}

async function partial(t,missing='R'){
  const f=setup(t);
  const source=await f.run(pair(2,3));
  assert.equal(source.final,'5');
  const task=missing==='R'?pair(2,8):pair(7,3);
  const bad=await f.run({...task,parallel:true,maxTurns:2},{invalid:missing});
  assert.equal(bad.reason,'partial');
  assert.deepEqual(f.calls,['L','R','main',missing]);
  const kept=bad.results.find(r=>r.ref);
  assert.equal(kept.reusedFrom.ref,source.results.find(r=>r.step===kept.step).ref);
  assert.equal(kept.count,1);
  const scope={workspace,run:bad.run};
  const preview=()=>previewResume(f.db,scope);
  const confirm=(plan,options)=>resumeQuick(f.db,{...scope,ticket:plan.ticket,maxTurns:plan.plannedTurns},
    {review:f.reviewer(options)});
  return {...f,source,task,bad,kept,scope,preview,confirm};
}

for(const missing of ['L','R'])test('a failed '+missing+' retains the other cached reader and only resumes the missing work',async t=>{
  const f=await partial(t,missing);
  const same={...f.task,run:'second',maxTurns:2};
  assert.throws(()=>previewQuick(f.db,same),{code:'TURN_LIMIT'});
  const reopened=f.open();
  const p=previewResume(reopened,f.scope);
  assert.equal(p.missing,missing);
  assert.equal(p.keepRef,f.kept.ref);
  assert.equal(p.plannedTurns,2);
  const r=await resumeQuick(reopened,{...p,maxTurns:2},{review:f.reviewer()});
  assert.equal(r.final,'10');
  assert.equal(r.coverage.complete,true);
  assert.equal(r.newTurns,2);
  assert.deepEqual(r.reused,f.bad.reused);
  assert.equal(r.results.find(row=>row.step===p.kept).ref,f.kept.ref);
  const replay=await f.confirm(f.preview());
  assert.equal(replay.newTurns,0);
  assert.equal(replay.final,r.final);
  assert.deepEqual(f.calls,['L','R','main',missing,missing,'main']);
  assert.equal(previewQuick(reopened,{...same,text:'new rule\n'+same.text,maxTurns:1}).plannedTurns,1);
});

// Simulate pre-upgrade cached records in both copies of the original partial receipt.
function editReceipt({db},table,run,edit){
  const suffix=' WHERE workspace=? AND run=?';
  const data=JSON.parse(db.prepare('SELECT receipt FROM '+table+suffix).get(workspace,run).receipt);
  edit(data);
  db.prepare('UPDATE '+table+' SET receipt=?'+suffix).run(JSON.stringify(data),workspace,run);
}

test('a legacy cached vector missing count is validated against the saved request',async t=>{
  const f=await partial(t);
  for(const table of ['quick_reviews','consult_runs']){
    editReceipt(f.db,table,f.bad.run,q=>{delete q.results[0].count;});
  }
  const r=await f.confirm(f.preview());
  assert.equal(r.final,'10');
  assert.deepEqual(r.calls.map(c=>c.step),['R','@main']);
  assert.deepEqual(r.reused,f.bad.reused);
});

test('a second interruption can reuse a previously recovered source and cannot be double-confirmed',async t=>{
  const f=await partial(t);
  const first=await f.confirm(f.preview());
  const second=await f.run({...pair(2,9),maxTurns:2},{invalid:'R'});
  assert.equal(second.reused[0].ref,first.results[0].ref);
  const plan=previewResume(f.db,second);
  const gate=Promise.withResolvers();
  const work=resumeQuick(f.db,{...plan,maxTurns:2},{review:f.reviewer({before:()=>gate.promise})});
  const replay=await resumeQuick(f.open(),{...plan,maxTurns:2},{review:f.reviewer()});
  gate.resolve();
  const r=await work;
  assert.equal(replay.status,'unconfirmed');
  assert.equal(replay.newTurns,0);
  assert.equal(r.final,'11');
  assert.deepEqual(f.calls,['L','R','main','R','R','main','R','R','main']);
});

test('cancellation never grants a fresh reader, including when a later reader was a cache hit',async t=>{
  const f=setup(t);
  await f.run(pair(2,3));
  const stop=new AbortController();
  const r=await quickReview(f.db,{...pair(7,3),maxTurns:2},
    {signal:stop.signal,review:f.reviewer({before:()=>stop.abort()})});
  assert.equal(r.status,'incomplete');
  assert.equal(r.final,undefined);
  assert.deepEqual(f.calls,['L','R','main','L']);
  assert.throws(()=>previewResume(f.db,r),blocked);
});

test('reused plain text preserves unknown spend, the original scope and the two-turn cap',async t=>{
  const f=setup(t);
  await f.run({workspace,text:text(2,3),pair:true});
  const bad=await f.run({workspace,text:text(2,8),pair:true,maxTurns:2},{timeout:'R'});
  const plan=previewResume(f.db,bad);
  assert.equal(plan.previousUsageUnknown,true);
  for(const delta of [{ticket:'changed'},{workspace:'other'},{maxTurns:1}]){
    await assert.rejects(resumeQuick(f.db,{...plan,maxTurns:2,...delta},{review:f.reviewer()}),
      e=>blocked(e)||e.code==='TURN_LIMIT');
  }
  const r=await resumeQuick(f.db,{...plan,maxTurns:2},{review:f.reviewer()});
  assert.equal(r.final,'10');
  assert.equal(r.recovery.previousUsageUnknown,true);
  assert.deepEqual(f.calls,['L','R','main','R','R','main']);
});

const changes=[
  ['source revised',f=>revise(f.db,f.source.run)],
  ['current run revised',f=>revise(f.db,f.bad.run)],
  ['pending replacement of source',f=>f.db.checkpoint({workspace,run:f.source.run,inputVersion:1,
    kind:'result',step:'L',text:'changed',opId:'replacement'})],
  ['retained copy rejected',f=>f.db.reviewResults({...f.scope,opId:'deny',inputVersion:1,
    results:[{step:'L',ref:f.kept.ref,decision:'rejected',reason:'unsupported'}]})],
  ['source body changed',f=>f.db.db.prepare('UPDATE entries SET body=? WHERE ref=?').run(Buffer.from('edited'),f.kept.reusedFrom.ref)],
  ['current body changed',f=>f.db.db.prepare('UPDATE entries SET body=? WHERE ref=?').run(Buffer.from('edited'),f.kept.ref)],
  ['source coverage lost',f=>editReceipt(f.db,'quick_reviews',f.source.run,q=>q.coverage.complete=false)],
  ['source approval revoked',f=>f.db.db.prepare("UPDATE entries SET decision='rejected' WHERE target_ref=?").run(f.kept.reusedFrom.ref)],
  ['wrong reference',f=>editReceipt(f.db,'consult_runs',f.bad.run,q=>q.results[0].reusedFrom.ref=f.kept.ref)],
  ['wrong cached count',f=>editReceipt(f.db,'consult_runs',f.bad.run,q=>q.results[0].count=2)],
  ['wrong provenance',f=>editReceipt(f.db,'quick_reviews',f.bad.run,q=>q.reused[0].run='other')],
  ['source digest changed',f=>f.db.db.prepare("UPDATE quick_reviews SET digest='edited' WHERE run=?").run(f.source.run)],
  ['source in another workspace',f=>f.db.db.prepare("UPDATE reader_index SET workspace='other' WHERE ref=?").run(f.kept.reusedFrom.ref)],
  ['newer pending pair',f=>f.run({...f.task,run:'other',reuse:false},{invalid:'R'})],
  ['newer rejected pair',f=>f.run({...f.task,run:'other',reuse:false},{reject:'L'})],
  ['newer accepted pair',f=>f.run({...f.task,run:'other',reuse:false})],
];
for(const [name,change] of changes)test('reused Quick reader fails closed on '+name,async t=>{
  const f=await partial(t);
  const p=f.preview();
  await change(f);
  const prior=f.calls.length;
  assert.throws(f.preview,blocked);
  await assert.rejects(f.confirm(p),blocked);
  assert.equal(f.calls.length,prior);
});

for(const phase of ['R','main'])test('source revision during recovery '+phase+' prevents acceptance and redispatch',async t=>{
  const f=await partial(t);
  const other=f.open();
  const r=await f.confirm(f.preview(),{before:step=>{if(step===phase)revise(other,f.source.run);}});
  assert.equal(r.status,'incomplete');
  assert.equal(r.final,undefined);
  assert.equal(r.newTurns,phase==='R'?1:2);
  assert.equal(f.db.latestResult({...f.scope,inputVersion:1},'L',r.throughSeq).decision,null);
  assert.equal((await f.confirm(f.preview())).newTurns,0);
  assert.equal(f.calls.length,4+r.newTurns);
});

for(const changed of [true,false])test('regular delta validates the cached source at final approval, changed='+changed,async t=>{
  const f=setup(t), other=f.open();
  const source=await f.run(pair(2,3));
  const next=await f.run({...pair(7,3),maxTurns:2},{before:step=>{
    if(changed&&step==='main')revise(other,source.run);
  }});
  assert.equal(next.status,changed?'incomplete':'reviewed');
  assert.equal(next.final,changed?undefined:'10');
  if(changed)assert.equal(next.reason,'PLAN_CHANGED');
  assert.equal(f.db.latestResult({workspace,run:next.run,inputVersion:1},'R',next.throughSeq).decision,
    changed?null:'accepted');
  assert.deepEqual(f.calls,['L','R','main','L','main']);
});

test('rejecting a retained reader does not allow reuse of a formerly approved hit',async t=>{
  const f=await partial(t);
  const r=await f.confirm(f.preview(),{reject:'L'});
  assert.equal(r.status,'disputed');
  assert.equal(r.final,undefined);
  assert.throws(()=>previewQuick(f.db,{...f.task,run:'other',maxTurns:2}),{code:'TURN_LIMIT'});
});

test('the new recovery permission does not apply to chat with reused evidence',async t=>{
  const f=setup(t);
  const args={workspace,run:'chat'};
  const branches=[{step:'L',brief:'first',from:'[L]',until:'[R]'},{step:'R',brief:'second',from:'[R]'}];
  const first=await consult(f.db,{...args,text:'[L]value=2[R]value=3',branches},{review:f.reviewer()});
  assert.equal(first.status,'ready');
  f.db.reviewResults({...args,inputVersion:1,opId:'approve',
    results:first.results.map(({ref,step})=>({ref,step,decision:'accepted',reason:'checked'}))});
  f.db.submit({...args,expectedVersion:1,opId:'edit',text:'[L]value=2[R]value=8'});
  const bad=await consult(f.db,{...args,inputVersion:2,branches,reuse:true,maxNew:1},{review:f.reviewer({timeout:'R'})});
  assert.equal(bad.status,'partial');
  assert.equal(bad.results[0].reusedFrom.ref,first.results[0].ref);
  await assert.rejects(consult(f.db,{...args,inputVersion:2,resume:'preview',maxNew:0},{review:f.reviewer()}),blocked);
  assert.deepEqual(f.calls,['L','R','R']);
});
