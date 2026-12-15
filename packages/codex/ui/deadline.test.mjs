import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Archive} from '../leanlink/store.mjs';
import {quickReview} from '../leanlink/quick.mjs';
import {failureDetails} from '../leanlink/consult.mjs';
import {describeCode} from './code.mjs';
import {formatReceipt} from './review.mjs';

const observed={progress:true,answer:true,terminal:true,usage:false};
function failed(stage){
  return Object.assign(new Error('private diagnostic'),{stage:'stopped',reason:'deadline',deadlineStage:stage,
    started:stage!=='setup',accepted:!['setup','admission'].includes(stage),deadlineKind:'overall',
    ...(stage==='setup'
      ? {observed:{progress:false,answer:false,terminal:false,usage:false}}
      : {observed:{...observed,secret:'private'},turnId:'bad id / redacted'})});
}
test('failure receipt whitelists only bounded deadline metadata',()=>{
  const info=failureDetails(failed('usage'));
  assert.deepEqual(info,{reason:'deadline',deadlineStage:'usage',accepted:true,deadlineKind:'overall',observed});
  assert.deepEqual(failureDetails({reason:'deadline',deadlineStage:'secret',deadlineKind:'secret',observed:{progress:'text'}}),{reason:'deadline'});
  assert.deepEqual(failureDetails({reason:'cancelled',deadlineStage:'usage',observed}),{reason:'cancelled'});
});
test('each deadline stage is distinct in both menu receipts',()=>{
  for(const [stage,pattern] of Object.entries({setup:/尚未提交/,admission:/未收到接收/,inference:/未获得完整答复/,
      completion:/未确认回合结束/,usage:/用量未核实/,cleanup:/清理超时/})){
    const r={run:'r',workspace:'w',status:'incomplete',reason:'deadline',calls:[],failure:failureDetails(failed(stage))};
    for(const s of [formatReceipt(r),describeCode({...r,status:'failed'})]){
      assert.match(s,pattern);assert.doesNotMatch(s,/private/);
    }
  }
});
test('conflicting turn evidence hides the unsubmitted hint and blocks a free retry',async t=>{
  const home=mkdtempDisposableSync(join(tmpdir(),'ll-deadline-'));
  const a=new Archive(home.path);
  t.after(()=>{a.close();home.remove()});
  for(const [i,evidence] of [{turnId:'bad id / redacted'},{observed}].entries()){
    const first=await quickReview(a,{text:'conflict '+i},{review:async()=>{
      throw Object.assign(failed('setup'),evidence);
    }});
    assert.equal(first.newTurns,1);
    assert.equal(first.calls[0].usage,null);
    assert.doesNotMatch(JSON.stringify(first),/redacted/);
    assert.doesNotMatch(formatReceipt(first),/尚未提交/);
    assert.match(formatReceipt(first),/有用量无法确认/);
  }
});
test('pre-admission and missing-usage failures survive a restart without repeating the paid call',async t=>{
  const home=mkdtempDisposableSync(join(tmpdir(),'ll-deadline-'));
  t.after(()=>home.remove());
  for(const stage of ['setup','usage']){
    const a=new Archive(home.path),task={text:'task '+stage};
    const first=await quickReview(a,task,{review:async()=>{throw failed(stage);}});
    assert.equal(first.newTurns,stage==='setup'?0:1);
    a.close();
    const b=new Archive(home.path);
    try{
      const replay=await quickReview(b,{...task,maxTurns:0},{review:()=>assert.fail()});
      assert.equal(replay.newTurns,0);
      assert.deepEqual(replay.failure,first.failure);
      assert.equal(replay.failure.deadlineStage,stage);
      assert.doesNotMatch(JSON.stringify(replay),/private/);
      if(stage==='usage')assert.match(formatReceipt(replay),/有用量无法确认/);
    }finally{b.close();}
  }
});
test('partial pair keeps a metered timed-out reader and its peer without guessing another charge',async t=>{
  const home=mkdtempDisposableSync(join(tmpdir(),'ll-deadline-'));
  const db=new Archive(home.path);
  t.after(()=>{db.close();home.remove();});
  const usage={input_tokens:22,cached_input_tokens:4,output_tokens:9};
  const task={pair:true,text:'sum\n【a】\nfirst\n【b】\nsecond'};
  const r=await quickReview(db,task,{review:async({step})=>{
    if(step==='a')return {text:'x',threadId:'t1',turnId:'x1',usage};
    throw Object.assign(failed('completion'),{usage});
  }});
  assert.equal(r.reason,'partial');
  assert.equal(r.calls[1].deadlineStage,'completion');
  assert.equal(r.calls[1].usage.output,9);
  const s=formatReceipt(r);
  assert.match(s,/未确认回合结束/);
  assert.match(s,/原任务共 2 次/);
  assert.doesNotMatch(s,/有用量无法确认/);
});
