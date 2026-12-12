import test from 'node:test';
import assert from 'node:assert/strict';
import {chatReceipt} from './chat-receipt.mjs';
import {consultationArgs} from './tools.mjs';
import {consult} from './consult.mjs';
import {Archive} from './store.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const task={workspace:'study',run:'first',text:'Example',branches:[{step:'x',brief:'a'},{step:'y',brief:'b'}]};
const row={model:'gpt-6.2-sol',effort:'medium',usage:{input:20,cached:3,output:8},threadId:'t',turnId:'v',timing:{startMs:11}};

test('compact consult views preserve decisions and the full metered replay without extra readers',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ll-receipt-'));
  const a=new Archive(dir,task.workspace);
  t.after(()=>{a.close();rmSync(dir,{recursive:true,force:true,maxRetries:3});});
  let count=0;
  const review=async ({step})=>{
    count++;
    return {threadId:'t'+step,turnId:'v'+step,usage:{input_tokens:23,cached_input_tokens:5,output_tokens:8},text:step.repeat(1201)};
  };
  const full=await consult(a,consultationArgs({...task,compact:true}),{review});
  const first=structuredClone(full),short=chatReceipt(full);
  assert.deepEqual(first,full);
  assert.equal(short.throughSeq,3);
  assert.equal(short.results[1].truncated,true);
  assert.equal(short.results[0].ref,full.results[0].ref);
  assert.deepEqual(short.usage,{input:46,cached:10,output:16});
  assert.equal(short.results[0].threadId,undefined);
  assert.equal(short.model,'gpt-6.2-sol');
  const replay=await consult(a,consultationArgs({...task,serial:true,compact:false}),{review});
  assert.equal(count,2);
  assert.equal(replay.newTurns,0);
  assert.deepEqual(replay.results,first.results);
  assert.equal(chatReceipt(replay).usage,undefined);
  assert.deepEqual(chatReceipt(replay).originalUsage,short.usage);
  assert.equal(a.read({...task,ref:first.results[1].ref,start:0,bytes:4096}).text,'y'.repeat(1201));
});

test('compact metadata retains errors, uncertainty, reuse and model overrides; unconfirmed has no invented counters',()=>{
  const bad={...row,usage:null,step:'b',error:'invalid_vector',started:true,effort:'high'};
  const r=chatReceipt({status:'partial',newTurns:2,results:[{...row,step:'a'},bad]});
  assert.equal(r.usage,null);
  assert.deepEqual(r.knownUsage,row.usage);
  assert.deepEqual(r.unknownUsageSteps,['b']);
  const replay=chatReceipt({status:'partial',newTurns:0,replayed:true,results:[{...row,step:'a'},bad]});
  assert.deepEqual(replay.knownOriginalUsage,row.usage);
  assert.equal(replay.knownUsage,undefined);
  assert.equal(r.results[1].error,'invalid_vector');
  assert.equal(r.results[1].effort,'high');
  assert.equal(r.results[0].effort,'medium');
  assert.ok(!Object.hasOwn(r.results[0],'timing'));
  const old={step:'a',started:false,usage:null,reusedFrom:{run:'old',ref:'id'}};
  const hit=chatReceipt({newTurns:1,results:[old,row]});
  assert.deepEqual(hit.usage,row.usage);
  assert.deepEqual(hit.results[0].reusedFrom,old.reusedFrom);
  assert.deepEqual(chatReceipt({status:'unconfirmed',newTurns:0}),{status:'unconfirmed',newTurns:0});
  for(const k of ['compact','serial']) assert.throws(()=>consultationArgs({...task,[k]:1}),{code:'INVALID_ARGUMENT'});
});
