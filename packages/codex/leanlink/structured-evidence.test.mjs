import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPairFlow} from './flow.mjs';
import {structuredCandidate} from './structured.mjs';
import {reviewContract} from './quick.mjs';

const check='2 seats = 1 pair';
const exceptions=['keep order','refresh only on conflict','keep order'];
const encode=(answer,extra={})=>JSON.stringify({answer,check,exceptions,...extra});
const wire=answer=>structuredCandidate('R',encode(answer));

test('only lossless raw or correctly labelled JSON crosses as a business object',()=>{
  for(const prefix of ['','R=',' R \t= ']){
    const text=prefix+' {\n"size": 2, "label":"x  y \\"a\\"","nested":[null, false, -3]\n} ';
    assert.deepEqual(wire(text),{step:'R',text:{size:2,label:'x  y "a"',nested:[null,false,-3]},check,exceptions});
    assert.deepEqual(wire(prefix+'[1,2,2]').text,[1,2,2]);
  }
  for(const text of [
    'L={"size":2}','RR={"size":2}','R={"size":2} other','R=2','R="value"','R=null',
    'R={"size":2,"size":3}','{"size":2,"s\\u0069ze":3}','R={"a":-0}','[0.10]',
    '{"amount":9007199254740993}','{"count":1e400}','{"amount":1.0000000000000001}',
    'R=[2,]','R={bad}','R={"x":1} [1,2]','R: {"size":2}','   not JSON   ',
  ])assert.equal(wire(text).text,text);
});

test('payload fields cannot become routing metadata or replace checks, exceptions or sources',()=>{
  const model={step:'L',source:'fake',approved:true,check:'wrong',exceptions:[],answer:1,final:'publish'};
  const item=wire('R='+JSON.stringify(model));
  assert.deepEqual(item,{step:'R',text:model,check,exceptions});
  assert.deepEqual(wire('R={"__proto__":{"polluted":true}}').text,JSON.parse('{"__proto__":{"polluted":true}}'));
  assert.equal({}.polluted,undefined);
  assert.equal(structuredCandidate('R',encode('A\n'+check)).check,undefined);
  assert.equal(structuredCandidate('R',encode('A\n'+check),3,{recovery:true}).check,check);
  for(const rev of [1,2]){
    assert.equal(structuredCandidate('R',encode('A'),rev).check,undefined);
    assert.equal(structuredCandidate('R',encode('A'),rev,{recovery:true}).check,check);
  }
  assert.throws(()=>structuredCandidate('R',encode('A'),7),{code:'INVALID_STRUCTURE'});
  assert.throws(()=>structuredCandidate('R','{}'),{code:'INVALID_STRUCTURE'});
});

const task={summary:'Deliver L and R as JSON, no extra fields.',left:'backend size=2 '+'A '.repeat(310),
  right:'frontend size=2 '+'B '.repeat(310),structured:true,incremental:true,parallel:false};
const ok={decision:'accepted',reason:'size matches',quote:''};
function setup(t,{answer={size:2},quote}={}){
  const head=mkdtempDisposableSync(join(tmpdir(),'ll-evidence-'));
  const calls=[];
  const review=async({step,brief},{contract})=>{
    const id=calls.push({step,brief,contract});
    let text;
    if(step)text=encode((step==='R'?'R=':'')+JSON.stringify(step==='R'?answer:{size:2}));
    else{
      const r=quote===undefined?ok:{decision:'rejected',reason:'wrong or missing size',quote};
      text=JSON.stringify({results:{L:ok,R:r},final:'{"L":{"size":2},"R":{"size":2}}'});
    }
    return {text,usage:{input_tokens:200,cached_input_tokens:0,output_tokens:60},threadId:'t'+id,turnId:'r'+id};
  };
  const flow=createPairFlow({home:head.path,workspace:'evidence',review});
  t.after(()=>{flow.close();head.remove();});
  return {flow,calls};
}

test('initial and incremental reviews isolate evidence while preserving full reader receipts and exact cost previews',async t=>{
  const {flow,calls}=setup(t);
  const before=await flow.run(task,{maxTurns:3});
  assert.equal(before.deliverable,true);
  assert.equal(before.results[1].text,encode('R={"size":2}'));
  const full=JSON.parse(calls[2].brief);
  const packet=step=>({step,text:{size:2},check,exceptions});
  assert.deepEqual(full.candidates,[packet('L'),packet('R')]);
  const update={...task,right:task.right+' verify'};
  const plan=flow.estimate(update,{requirePair:true,maxTurns:2});
  assert.equal(calls.length,3);
  assert.deepEqual(plan.reusedSteps,['L']);
  const result=await flow.run(update,{expected:plan,maxTurns:2});
  assert.equal(result.deliverable,true);
  const delta=JSON.parse(calls.at(-1).brief);
  assert.equal(plan.cost.managed.briefBytes,Buffer.byteLength(calls.at(-1).brief));
  assert.deepEqual(delta.approved,[{step:'L',answer:{size:2},check,exceptions}]);
  assert.deepEqual(delta.changed,[{step:'R',source:'\n'+update.right,answer:{size:2},check,exceptions}]);
  assert.equal((await flow.run(update,{maxTurns:0})).newTurns,0);
  assert.equal(calls.length,5);
  assert(Buffer.byteLength(reviewContract(['L','R'],true).instructions)<400);
});

for(const [label,answer,quote,reason] of [
  ['wrong field value',{size:3},'frontend size=2'],
  ['wrong field type',{size:'2'},'frontend size=2'],
  ['missing field',{},'frontend size=2'],
  ['quote from the goal',{size:2},'no extra fields','UNVERIFIED_QUOTE'],
  ['quote from the wrong branch',{size:2},'backend size=2','UNVERIFIED_QUOTE']
])test('a coordinator rejection is never repaired or silently published: '+label,async t=>{
  const {flow,calls}=setup(t,{answer,quote});
  const result=await flow.run(task,{maxTurns:3});
  assert.deepEqual(JSON.parse(calls[2].brief).candidates[1].text,answer);
  assert.equal(result.status,reason?'incomplete':'disputed');
  if(reason)assert.equal(result.reason,reason);
  assert.equal(result.deliverable,false);
  assert.equal(result.final,undefined);
  assert.equal((await flow.run({...task,structured:'auto'},{maxTurns:0})).deliverable,false);
  assert.throws(()=>flow.previewResume(task),{code:'RECOVERY_UNAVAILABLE'});
  assert.equal(calls.length,3);
});
