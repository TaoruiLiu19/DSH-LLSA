import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Archive} from './store.mjs';
import {quickReview,previewQuick} from './quick.mjs';

function setup(t) {
  const home=mkdtempSync(join(tmpdir(),'ll-quick-count-'));
  const a=new Archive(home,'quick');
  t.after(()=>{a.close();rmSync(home,{recursive:true,force:true,maxRetries:3});});
  return a;
}
const task={text:'合并\n[[a]]\n两人 1 和 2\n[[b]]\n两人 3 和 4',count:2,pair:true,parallel:true};
const usage={input_tokens:120,cached_input_tokens:5,output_tokens:38};
function reply(key,value) {
  return {threadId:key,turnId:key+'1',text:JSON.stringify(value),usage};
}
test('quick pairs honor overlap and vector contracts, and never reuse another length',async t=>{
  const a=setup(t);
  const calls=[];
  const gate=Promise.withResolvers();
  const review=async({step,brief},{contract})=>{
    calls.push(step);
    if (step) {
      assert.equal(contract.schema.properties.values.maxItems,2);
      if(step==='a')await gate.promise;
      else gate.resolve();
      return reply(step,{values:step==='a'?[1,2]:[3,4],reason:'checked'});
    }
    const {candidates}=JSON.parse(brief);
    assert.deepEqual(candidates.map(c=>c.text),['[1,2]\nchecked','[3,4]\nchecked']);
    const ok={quote:'',decision:'accepted',reason:'values sum to ten'};
    return reply('main',{results:{a:ok,b:ok},final:'10'});
  };
  const first=await quickReview(a,task,{review});
  assert.equal(first.final,'10');
  assert.equal(first.status,'reviewed');
  assert.equal(first.newTurns,3);
  assert.equal((await quickReview(a,{...task,parallel:false,maxTurns:0},{review})).newTurns,0);
  assert.equal(previewQuick(a,{...task,count:3}).plannedTurns,3);
  assert.throws(()=>previewQuick(a,{...task,count:0}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>previewQuick(a,{...task,pair:false}),{code:'INVALID_ARGUMENT'});
  assert.deepEqual(calls,['a','b',undefined]);
});
test('invalid vectors in quick stop before the aggregator; serial saves the second turn',async t=>{
  const a=setup(t);
  const review=async({step})=>reply(step,{values:[1,2,3],reason:'extra value'});
  const r=await quickReview(a,{...task,parallel:false},{review});
  assert.equal(r.newTurns,1);assert.equal(r.status,'incomplete');
  assert.equal(r.results[0].error,'invalid_vector');
  assert.equal(r.results[1].error,'skipped');
  assert.equal(r.final,undefined);
  assert.equal((await quickReview(a,task,{review})).newTurns,0);
});
