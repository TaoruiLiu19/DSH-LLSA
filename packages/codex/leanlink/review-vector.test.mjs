import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Archive } from './store.mjs';
import { consultationArgs, invoke, findTool } from './tools.mjs';
import { consult } from './consult.mjs';
import { vectorText, vectorContract, MAX_REVIEW_VALUES } from './review-vector.mjs';

const scope = {workspace:'local', run:'vector'};
const text = 'header\n[A]\n1\n[B]\n2';
const branches = [
  {step:'a',brief:'check',from:'[A]',until:'[B]',count:2},
  {step:'b',brief:'check',from:'[B]',count:2},
];
const usage = {input_tokens:40,cached_input_tokens:12,output_tokens:7};
const valid = JSON.stringify({values:[3,-1],reason:'items: 3 and -1'});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'ll-vectors-'));
  const a = new Archive(dir,scope.workspace);
  t.after(()=>{a.close();rmSync(dir,{recursive:true,force:true,maxRetries:3});});
  const calls = [];
  function run(data={},respond=()=>valid) {
    return consult(a,{...scope,branches,...data},{review:async (q,options)=>{
      calls.push({step:q.step,contract:options?.contract});
      return {threadId:'reader-'+q.step,turnId:'only-'+q.step,usage,text:respond(q)};
    }});
  }
  return {a,calls,run};
}

test('explicit vector size is validated before reserving an input or paying a reader',async t=>{
  const {a,calls,run}=fixture(t);
  for(const count of [0,-1,1.5,MAX_REVIEW_VALUES+1,Infinity,true,null,'2']){
    const data={text,branches:[branches[0],{...branches[1],count}]};
    assert.throws(()=>consultationArgs({...scope,...data}),{code:'INVALID_ARGUMENT'});
    await assert.rejects(run(data),{code:'INVALID_ARGUMENT'});
  }
  assert.equal(calls.length,0);
  assert.equal(a.run(scope.workspace,scope.run),undefined);
  for(const count of [1,MAX_REVIEW_VALUES]){
    const data={...scope,text,branches:[branches[0],{...branches[1],count}]};
    assert.deepEqual(consultationArgs(data),data);
    const vector=vectorContract(count).schema.properties.values;
    assert.equal(vector.minItems,count);
    assert.equal(vector.maxItems,count);
    assert.equal(vector.items.type,'integer');
  }
});

test('valid integer vectors retain order and signs, reject extra or lost data and rounding',()=>{
  assert.equal(vectorText(valid,2),'[3,-1]\nitems: 3 and -1');
  const values=[Number.MIN_SAFE_INTEGER,0,Number.MAX_SAFE_INTEGER];
  const reason='核对："正负": 三项。';
  assert.equal(vectorText(JSON.stringify({reason,values}),3),JSON.stringify(values)+'\n'+reason);
  for(const raw of [
    '[3,-1]',valid+' trailing',valid+valid,'{}','null','{"values":[1,2],"reason":null}',
    '{"values":[1,2],"reason":"ok","extra":false}',
    '{"values":[1,2],"values":[3,-1],"reason":"ok"}',
    '{"reason":"other","\\u0072eason":"ok","values":[3,-1]}',
    ...['1.000000000000000000001','9007199254740992','1.5','2e4','1e999','"7"','true','null','[7]','{}']
      .map(value=>'{"values":[3,'+value+'],"reason":"ok"}'),
    ...['\u200b','\0abc','one\ntwo','a\u2028b','\ud800','长'.repeat(201)].map(reason=>JSON.stringify({values:[3,-1],reason})),
    ...[[3],[3,-1,5],[],[3,-1.5],null,'3 -1'].map(values=>JSON.stringify({values,reason:'ok'})),
  ]) assert.equal(vectorText(raw,2),undefined,raw);
});

test('mixed text and vector calls use separate contracts and keep exact validated archive text',async t=>{
  const {a,run,calls}=fixture(t);
  const data={text,branches:[branches[0],{step:'b',brief:'read'}]};
  const r=await run(data,q=>q.step==='a'?valid:'00012\nnormal text');
  assert.equal(r.status,'ready');
  assert.deepEqual(calls.find(x=>x.step==='a').contract, vectorContract(2));
  assert.equal(calls.find(x=>x.step==='b').contract,undefined);
  assert.deepEqual(r.results.map(x=>x.text),['[3,-1]\nitems: 3 and -1','00012\nnormal text']);
  for(const v of r.results)assert.equal(a.read({...scope,ref:v.ref,start:0,bytes:4096}).text,v.text);
  assert.deepEqual((await run(data)).results,r.results);
  await assert.rejects(run({text}),{code:'CONSULT_CONFLICT'});
  assert.equal(calls.length,2);
});

test('a 13-item answer for 12 IDs is withheld before indexing, metered once and never retried',async t=>{
  const {a,run,calls}=fixture(t);
  const data={text,branches:[branches[0],{...branches[1],count:12}]};
  const r=await run(data,q=>q.step==='a'?valid:JSON.stringify({values:[1,1,1,1,0,1,0,1,1,1,1,1,1],reason:'sensitive'}));
  assert.equal(r.status,'partial');
  assert.equal(r.newTurns,2);
  const rejected=r.results[1];
  assert.equal(rejected.error,'invalid_vector');
  assert.equal(rejected.threadId,'reader-b');
  assert.equal(rejected.turnId,'only-b');
  assert.deepEqual(rejected.usage,{input:40,cached:12,output:7});
  assert.equal(rejected.ref,undefined);
  assert.equal(rejected.text,undefined);
  assert.ok(!JSON.stringify(r).includes('sensitive'));
  assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM reader_index').get().n,1);
  assert.equal(a.lookup(scope).entries.length,2);
  assert.ok(a.lookup(scope).coverage.pending.includes('b'));
  assert.equal((await run(data)).newTurns,0);
  assert.equal(calls.length,2);
});

test('a changed or removed count cannot reuse an accepted vector across revisions',async t=>{
  const {a,run,calls}=fixture(t);
  const r=await run({text});
  const approved=invoke(a,findTool('leanlink_review_results'),{...scope,opId:'checked',inputVersion:1,expectedSeq:r.throughSeq,
    results:r.results.map(({step,ref})=>({step,ref,decision:'accepted',reason:'checked against source'}))});
  assert.equal(approved.coverage.complete,true);
  invoke(a,findTool('leanlink_submit'),{...scope,opId:'revision',expectedVersion:1,patches:[{before:'1',after:'4'}]});
  const data={inputVersion:2,maxNew:1,reuse:true};
  for(const count of [1,undefined]){
    await assert.rejects(run({...data,branches:[branches[0],{...branches[1],count}]}),{code:'TURN_LIMIT'});
  }
  const revised=await run(data);
  assert.equal(revised.newTurns,1);
  assert.equal(revised.results[1].reusedFrom.ref,r.results[1].ref);
  assert.equal(revised.results[1].text,r.results[1].text);
  assert.deepEqual(calls.map(x=>x.step),['a','b','a']);
});
