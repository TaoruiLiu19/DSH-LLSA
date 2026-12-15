import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPairFlow} from './flow.mjs';
import {structuredText,compactAnswer,structuredContract} from './structured.mjs';

const row={answer:'[2,-3] cents, order A:B',check:'2−3 = −1',exceptions:['VOID X3: skip','retain 0']};
test('shorter instructions keep the wire schema and support pre-upgrade recovery',()=>{
  const v1=structuredContract(1),latest=structuredContract();
  assert.deepEqual(v1.schema,latest.schema);
  assert(latest.instructions.length<0.65*v1.instructions.length);
  for(const word of ['units','order','IDs','citations','check','exceptions','ambiguities','No tools'])
    assert(latest.instructions.includes(word),word);
  assert.throws(()=>structuredContract(111),{code:'INVALID_STRUCTURE'});
});
test('validate the complete envelope without silently merging duplicate keys',()=>{
  const canonical=JSON.stringify(row);
  assert.equal(structuredText(canonical),canonical);
  assert.equal(structuredText(JSON.stringify(row,null,2)),canonical);
  assert.deepEqual(JSON.parse(compactAnswer(canonical)),{answer:row.answer+'\n'+row.check,exceptions:row.exceptions});
  for(const previous of [1,2])assert.deepEqual(JSON.parse(compactAnswer(canonical,previous)),
    {answer:row.answer,exceptions:row.exceptions});
  for(const malformed of [
    '',null,[],canonical.replace('{"answer"', '{"ans\\u0077er":"changed","answer"'),
    ...[{answer:1},{answer:' '},{check:''},{exceptions:null},{exceptions:[null]},
      {exceptions:['']},{exceptions:[{}]},{extra:1},{answer:'\ud800'}].map(p=>JSON.stringify({...row,...p})),
  ]){
    assert.equal(structuredText(malformed),undefined);
    assert.throws(()=>compactAnswer(malformed),{code:'INVALID_STRUCTURE'});
  }
});
const input={summary:'Report the unit total',left:'first source '+'X '.repeat(500),right:'second source '+'Y '.repeat(500),structured:true,incremental:true,parallel:false};
function make(t,mutate={}){
  const tmp=mkdtempDisposableSync(join(tmpdir(),'ll-message-'));
  const calls=[];
  const flow=createPairFlow({workspace:'packets',home:tmp.path,review:async(req,opts)=>{
    const id=calls.push({req,opts});
    const ok={decision:'accepted',reason:'checked totals',quote:''};
    const q=mutate.rejected?{decision:'rejected',reason:'missing unit',quote:'first source'}:ok;
    const text=req.step ? mutate.invalid??JSON.stringify({...row,exceptions:req.step==='L'?row.exceptions:[]}) :
      JSON.stringify({results:{L:q,R:ok},final:'net'});
    return {text,threadId:'thread-'+id,turnId:'turn-'+id,usage:{input_tokens:51,output_tokens:22,cached_input_tokens:0}};
  }});
  t.after(()=>{flow.close();tmp.remove()});
  return {flow,calls};
}
test('compact transport keeps order, duplicates, signs, units, textual caveats and citations',()=>{
  const pack=(answer,check)=>compactAnswer(JSON.stringify({answer,check,exceptions:[]}));
  for(const [answer,check] of [['CBBC','[1,3,3,5]'],['[3,1,3,5]','[1,3,3,5]'],['−15 kg','15 kg'],
    ['[1,3,5]','[1,3,3,5]'],['ruling','except the archived invoices'],['ok','source [3]']]){
    assert.equal(pack(answer,check),answer+'\n'+check);
    assert.equal(pack(answer+'\n'+check,check),answer+'\n'+check);
  }
});
test('all check lines and exceptions reach both the first and the incremental reviewer',async t=>{
  const {flow,calls}=make(t);
  const first=await flow.run(input,{maxTurns:3});
  assert.equal(first.deliverable,true);
  assert.deepEqual(calls[0].opts.contract,structuredContract());
  assert.equal(JSON.parse(first.results[0].text).check,row.check);
  const brief=JSON.parse(calls[2].req.brief);
  assert.equal(brief.candidates[1].text,row.answer+'\n'+row.check);
  assert.deepEqual(JSON.parse(brief.candidates[0].text).exceptions,row.exceptions);
  assert.equal(JSON.parse(brief.candidates[0].text).answer,row.answer+'\n'+row.check);
  assert.match(calls[2].opts.contract.instructions,/internal data/);
  assert(first.communication.sentBytes<first.communication.storedBytes);
  const change={...input,summary:'report a total for each store'};
  const second=await flow.run(change,{maxTurns:1});
  assert.equal(second.newTurns,1);
  assert.deepEqual(second.aggregation.omitted,['L','R']);
  assert.deepEqual(JSON.parse(JSON.parse(calls[3].req.brief).approved[0].answer).exceptions,row.exceptions);
  assert.equal(JSON.parse(calls[3].req.brief).approved[1].answer,row.answer+'\n'+row.check);
  assert.match(calls[3].opts.contract.instructions,/internal data/);
  assert.equal((await flow.run(change,{maxTurns:0})).newTurns,0);
  assert.equal(flow.preview({...change,structured:false}).plannedTurns,3);
  assert.equal(calls.length,4);
});
test('invalid structured output stops serial dispatch before a second paid call',async t=>{
  const {flow,calls}=make(t,{invalid:'{"answer":"ok","check":"missing exceptions"}'});
  const r=await flow.run(input,{maxTurns:3});
  assert.equal(r.deliverable,false);
  assert.equal(r.results[0].error,'invalid_structure');
  assert.equal(calls.length,1);
  assert.equal((await flow.run(input,{maxTurns:0})).deliverable,false);
});
test('a changed reader protocol invalidates a paid plan but never reopens a finished job',async t=>{
  const {flow,calls}=make(t);
  const plan=flow.preview(input);
  assert.equal(plan.readerRevision,3);
  const old={...plan,readerRevision:2};
  await assert.rejects(flow.run(input,{maxTurns:3,expected:old}),{code:'PLAN_CHANGED'});
  assert.equal(calls.length,0);
  const initial=await flow.run(input,{maxTurns:3,expected:plan});
  assert.equal(initial.readerRevision,plan.readerRevision);
  const replay=await flow.run(input,{maxTurns:0,expected:old});
  assert.equal(replay.newTurns,0);
  assert.equal(replay.final,initial.final);
  assert.equal(calls.length,3);
});
test('a dispute still blocks publication, regardless of valid packet syntax',async t=>{
  const {flow}=make(t,{rejected:true});
  const r=await flow.run(input,{maxTurns:3});
  assert.equal(r.deliverable,false);assert.equal(r.status,'disputed');assert.equal(r.final,undefined);
  assert.equal(flow.preview({...input,summary:'new goal'}).plannedTurns,3);
});
test('no silent switch from typed vectors or plain workers to structured mode',t=>{
  const {flow,calls}=make(t);
  for(const opts of [{structured:'true'},{structured:null},{count:2}]){
    assert.throws(()=>flow.preview({...input,...opts}),{code:'INVALID_ARGUMENT'});
  }
  assert.equal(calls.length,0);
});
