import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {interactive} from './review.mjs';
import {quickReview} from '../leanlink/quick.mjs';

const pair='求合计\n【L】\n左侧 7\n【R】\n右侧 5';
const submit=(option,body=pair,action='/confirm')=>'A\n'+option+'\n'+body+'\n/run\n'+action+'\n';
function fixture(t){
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-advanced-pair-'));
  const env={CODEX_LEANLINK_WORKSPACE:'advanced',CODEX_LEANLINK_HOME:temp.path};
  const before=Object.entries(env).map(([key])=>[key,process.env[key]]);
  Object.assign(process.env,env);
  t.after(()=>{
    for(const [k,v] of before){
      if(v===undefined)delete process.env[k];else process.env[k]=v;
    }
    temp.remove();
  });
  const jobs=[];
  const go=async(text,dispatch)=>{
    const logs=[];
    const receipt=await interactive({
      input:Readable.from([text]),log:s=>logs.push(s),
      review:async(db,task,opts)=>{
        jobs.push({task,expected:opts.expected});
        if(dispatch)return dispatch(db,task,opts);
        return {status:'incomplete',reason:'fixture'};
      },
    });
    return {log:logs.join('\n'),receipt};
  };
  return {go,jobs};
}
test('advanced pair requires an explicit option, preview, and separate send line',async t=>{
  const {go,jobs}=fixture(t);
  for(const text of ['A\n','A\n3\n','a\n\n','A\nno\n2\n'+pair+'\n/run\n/confirm\n', 'A\n/run\n/confirm\n'])
    await go(text);
  for(const action of ['', 'yes', '/confirm ', '/run', '/confirm patient']){
    const {log}=await go(submit('1',pair,action));
    assert.match(log,/普通文本分审。预计双人分审加汇总，新增最多 3 次/);
    assert.match(log,/已取消/);
  }
  assert.equal(jobs.length,0);
});
test('the host menu alone controls incremental, structured and direct field flags',async t=>{
  const {go,jobs}=fixture(t);
  const body=pair+'\n3\n/confirm\n{"directKeys":["L","R"],"structured":true}';
  await go(submit('1',body).replace(/^A/u,'a'));
  await go(submit('2',body,'/serial'));
  const {log}=await go(submit('3',body));
  assert.match(log,/顶层字段 L、R/);
  assert.equal(jobs.length,3);
  for(const [i,{task,expected}]of jobs.entries()){
    assert.equal(task.pair,true);
    assert.equal(task.auto,undefined);
    assert.equal(task.text,body);
    assert.equal(task.incremental,true);
    assert.equal(task.parallel,i!==1);
    assert.equal(task.structured,i!==0);
    assert.deepEqual(task.directKeys,i===2?['L','R']:undefined);
    assert.equal(expected.plannedTurns,3);
    assert.equal(task.maxTurns,expected.plannedTurns);
    assert.equal(expected.newTurns,0);
  }
  assert.equal(new Set(jobs.map(j=>j.expected.digest)).size,3);
});
test('copy mode rejects wrong, extra, embedded and empty section headings before sending',async t=>{
  const {go,jobs}=fixture(t);
  for(const body of [pair.replace('【R】','【a】'),pair.replace('【R】','【L】'),
      pair.replace('【L】','行内【L】'),pair.replace('左侧 7',' '),pair+'\n【extra】\nX'])
    await assert.rejects(go(submit('3',body)),e=>['TEXT_INPUT','INVALID_ARGUMENT'].includes(e.code));
  assert.equal(jobs.length,0);
  await go(submit('2',pair.replace('【L】','【left】').replace('【R】','【right】')));
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].task.directKeys,undefined);
});

function simulatedReview(calls,exceptions=[]){
  const review=async(req,opts)=>{
    const n=calls.push(req.step??'main');
    const value=req.step==='L'?7:5;
    const text=req.step ?
      JSON.stringify({answer:JSON.stringify({value}),check:'checked '+value,exceptions}) :
      JSON.stringify({L_ok:true,L_quote:'',L_check:'7',R_ok:true,R_quote:'',R_check:'5',
        final:JSON.stringify(exceptions.length?{L:{value:7},R:{value:5},sum:12}:{sum:12})});
    return {text,threadId:'t'+n,turnId:'v'+n,usage:{input_tokens:20,cached_input_tokens:0,output_tokens:5}};
  };
  review.guarded=true;
  return (db,task,opts)=>quickReview(db,task,{...opts,review});
}
test('advanced direct copies use the actual preview budget on cold, goal-only and single-side changes and zero-turn replay',async t=>{
  const {go,jobs}=fixture(t), calls=[];
  const send=simulatedReview(calls);
  const first=await go(submit('3'),send);
  assert.deepEqual(JSON.parse(first.receipt.final),{L:{value:7},R:{value:5},sum:12});
  assert.match(first.log,/已原样复制审核通过的字段 L、R/);
  const again=await go(submit('3',pair,''),send);
  assert(again.receipt.replayed&&again.receipt.newTurns===0);
  assert.match(again.log,/新增最多 0 次/);
  const edited=pair.replace('求合计','汇总两店金额');
  await go(submit('3',edited,'/serial'),send);
  assert.equal(jobs.length,2);
  const revised=await go(submit('3',edited),send);
  assert.match(revised.log,/新增最多 1 次/);
  const right=await go(submit('3',edited.replace('右侧','右侧确认')),send);
  assert.match(right.log,/新增最多 2 次/);
  assert.deepEqual(jobs.map(j=>j.task.maxTurns),[3,0,1,2]);
  assert.deepEqual(jobs.map(j=>j.expected.plannedTurns),[3,0,1,2]);
  assert.deepEqual(calls,['L','R','main','main','R','main']);
});
test('the receipt identifies fallback when reader exceptions prevent direct copies',async t=>{
  const {go}=fixture(t),calls=[];
  const {log,receipt}=await go(submit('3'),simulatedReview(calls,['retain qualifier']));
  assert.deepEqual(receipt.copiedKeys,[]);
  assert.match(log,/本轮未直接复制字段/);
  assert.equal(calls.length,3);
});
