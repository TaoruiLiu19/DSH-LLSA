import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,realpathSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {Archive} from './store.mjs';
import {pressureInfo} from './review-pressure.mjs';
import {describeCode} from '../ui/code.mjs';
import {runCode,codeHistory} from './code.mjs';
import {codeRequest} from './code-request.mjs';
import {readProject} from './code-files.mjs';
import {checkCode} from './code-check.mjs';

const verdict=code=>({ok:code==='PASS',code,detail:'',elapsedMs:1});
const success='export function sum(a,b) {return a+b}';
const bad='export function sum(a,b) {return a-b}';
const answer=(i,source=success)=>({text:JSON.stringify({'sum.mjs':source}),threadId:'t'+i,turnId:'a'+i,profile:'compact',
  usage:{input_tokens:120,cached_input_tokens:50,output_tokens:90,reasoning_output_tokens:15}});
function fixture(t){
  const root=mkdtempSync(join(realpathSync.native(tmpdir()),'leanlink-fix-'));
  const write=(name,body)=>writeFileSync(join(root,name),body);
  const read=()=>readFileSync(join(root,'sum.mjs'),'utf8');
  write('sum.mjs',bad);
  write('context.mjs','export const label="ok"');
  write('unselected.mjs','SECRET'.repeat(15000));
  write('test.mjs',"import {sum} from './sum.mjs'; import assert from 'node:assert/strict';assert.equal(sum(2,3),5);console.log('PASS')");
  const task={root,targets:['sum.mjs'],test:'test.mjs',context:['context.mjs'],task:'计算总和'};
  const a=new Archive(root,'local');
  t.after(()=>{a.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  let n=0;
  const call=(action,candidate,opts={})=>runCode(a,task,{action,candidate,check:checkCode,review:async()=>answer(++n),...opts});
  return {a,root,task,read,write,call,count:()=>n};
}
const error=code=>e=>e.code===code;
test('code tasks share overload state and never repeat a failed generation',async t=>{
  const {a,call,task}=fixture(t);
  const check=async()=>verdict('PASS');
  let calls=0;
  const review=async()=>{
    calls++;
    throw Object.assign(new Error('private content'),{started:true,accepted:true,reason:'runtime',stage:'inference',
      providerCode:'rateLimitExceeded',httpStatus:429});
  };
  const failed=await call('generate',undefined,{review,check});
  assert.equal(failed.failure.providerCode,'rateLimitExceeded');
  assert.equal(failed.newTurns,1);
  assert.equal(failed.calls[0].usage,null);
  assert.match(describeCode(failed),/限流/);
  assert.doesNotMatch(JSON.stringify(failed),/private content/);
  assert.equal(pressureInfo(a,'local').serial,true);
  assert.equal((await call('generate',undefined,{review,check})).newTurns,0);
  task.task='另一份任务';
  const controller=new AbortController();
  const waiting=call('generate',undefined,{review,check,signal:controller.signal});
  await new Promise(resolve=>setImmediate(resolve));
  controller.abort();
  await assert.rejects(waiting,{name:'AbortError'});
  assert.equal((await call('show')).status,'new');
  assert.equal(calls,1);
});
test('real probe, verify, explicit apply, receipt replay and input selection',async t=>{
  const {call,read,count,task}=fixture(t);
  const request=codeRequest(readProject(task),task.task);
  assert.doesNotMatch(request.brief,/SECRET|leanlink-fix-/);
  const plan=await call('probe');
  assert.equal(plan.bytes,Buffer.byteLength(request.brief));
  assert.equal(count(),0);
  const r=await call('generate',undefined,{expectedInput:plan.input});
  assert.equal(r.newTurns,1);assert.equal(r.calls[0].profile,'compact');
  assert.equal(r.changes,undefined);
  assert.deepEqual((await call('show')).changes,{'sum.mjs':success});
  assert.equal((await call('generate')).newTurns,0);
  await assert.rejects(call('apply',r.candidate),error('NOT_VERIFIED'));
  await assert.rejects(call('verify','different'),error('CANDIDATE_MISMATCH'));
  const v=await call('verify',r.candidate);
  assert.equal(v.status,'verified');
  assert.equal(read(),bad);
  assert.equal((await call('apply',v.candidate)).status,'applied');
  assert.equal(read(),success);
  assert.equal((await call('generate')).newTurns,0);
  assert.equal(count(),1);
});
test('green baseline, false completion and infrastructure errors do not authorize publication',async t=>{
  const {call,read}=fixture(t);
  const {candidate}=await call('generate');
  for(const [old,now,status] of [['PASS','PASS','not_reproduced'],['RESTRICTED','PASS','blocked'],['TEST_FAILED','NO_PASS','blocked'],['TEST_FAILED','IO','blocked'],['TIMEOUT','TIMEOUT','rejected']]){
    const r=await call('verify',candidate,{check:async({files})=>verdict(files['sum.mjs']===bad?old:now)});
    assert.equal(r.status,status);
    await assert.rejects(call('apply',candidate),error('NOT_VERIFIED'));
    assert.equal(read(),bad);
  }
});
test('write rechecks the candidate even if it passed before',async t=>{
  const {call,read}=fixture(t);
  const {candidate}=await call('generate');
  assert.equal((await call('verify',candidate)).status,'verified');
  const end=await call('apply',candidate,{check:async()=>verdict('TEST_FAILED')});
  assert.equal(end.status,'rejected');assert.equal(read(),bad);
});
test('missing coverage blocks publication until a new local test demonstrates the change',async t=>{
  const {task,call,read,write}=fixture(t);
  task.targets.push(task.context.pop());
  const changes={'sum.mjs':success,'context.mjs':'export const label="corrected"'};
  const r=await call('generate',null,{review:async()=>({...answer(1),text:JSON.stringify(changes)})});
  const initial=await call('verify',r.candidate);
  assert.equal(initial.status,'verified');
  assert.deepEqual(initial.coverageGaps,[{name:'context.mjs',code:'PASS'}]);
  await assert.rejects(call('apply',r.candidate),error('COVERAGE_GAP'));
  assert.equal(read(),bad);
  await assert.rejects(call('apply',r.candidate,{acceptGaps:true}),error('COVERAGE_GAP'));
  write('extra.mjs',"import {label} from './context.mjs';import assert from 'node:assert';assert.equal(label,'corrected');console.log('PASS')");
  task.acceptance=['extra.mjs'];
  assert.equal((await call('generate')).newTurns,0);
  await assert.rejects(call('apply',r.candidate),error('RECHECK_REQUIRED'));
  const rechecked=await call('verify',r.candidate);
  assert.deepEqual(rechecked.coverageGaps,[]);
  assert.equal(rechecked.check.tests.length,2);
  task.acceptance=[];
  await assert.rejects(call('apply',r.candidate),error('PROJECT_CONFLICT'));
  task.acceptance=['extra.mjs'];
  const result=await call('apply',r.candidate);
  assert.equal(result.status,'applied');
  assert.equal(result.calls.length,1);
});
test('independent acceptance rejects a superficially correct answer, withholds evidence from both paid requests',async t=>{
  const {call,write,task}=fixture(t);
  write('local-only.mjs',"import {sum} from './sum.mjs';import assert from 'node:assert';assert.equal(sum(-4,5),1,'PRIVATE_ASSERT');console.log('PASS')");
  task.acceptance=['local-only.mjs'];
  let n=0;
  const review=async({brief})=>{
    assert.doesNotMatch(brief,/local-only|PRIVATE_ASSERT/u);
    const faulty='export const sum=()=>5';
    return n++?{...answer(2),text:JSON.stringify({'sum.mjs':[{old:faulty,new:success}]})}:answer(1,faulty);
  };
  const {candidate}=await call('generate',null,{review});
  const check=await call('verify',candidate);
  assert.deepEqual(check.check.tests.map(t=>t.code),['PASS','TEST_FAILED']);
  assert.equal(check.status,'rejected');
  const fixed=await call('repair',candidate,{review});
  assert.equal((await call('verify',fixed.candidate)).status,'verified');
  write('local-only.mjs',"console.log('PASS')");
  await assert.rejects(call('apply',fixed.candidate),error('PROJECT_CONFLICT'));
});
test('preflight and encoding errors spend zero turns',async t=>{
  const {call,count,write}=fixture(t);
  assert.equal((await call('generate',null,{check:async()=>verdict('PREFLIGHT')})).status,'blocked');
  write('context.mjs','"'.repeat(18000));
  await assert.rejects(call('generate'),error('CONTEXT_LIMIT'));
  assert.equal(count(),0);
});
test('preview and accepted snapshots reject stale context, source or tests',async t=>{
  const {call,write,count}=fixture(t);
  const {input}=await call('probe');
  write('context.mjs','export const label=1');
  await assert.rejects(call('generate',null,{expectedInput:input}),error('PROJECT_CONFLICT'));
  assert.equal(count(),0);
  const {candidate}=await call('generate');
  write('test.mjs',"console.log('PASS')");
  await assert.rejects(call('verify',candidate),error('PROJECT_CONFLICT'));
  await assert.rejects(call('generate'),error('PROJECT_CONFLICT'));
  assert.equal(count(),1);
});
test('code admission rechecks the selected files after login without submitting stale input',async t=>{
  const {call,write}=fixture(t);
  const outcome=await call('generate',null,{review:async(req,{beforeSubmit})=>{
    assert.equal(beforeSubmit(),true);
    write('context.mjs','changed during startup');
    assert.throws(beforeSubmit,error('PROJECT_CONFLICT'));
    throw Object.assign(new Error(),{started:false,accepted:false,reason:'stale',stage:'stale'});
  }});
  assert.equal(outcome.status,'not_started');
  assert.equal(outcome.newTurns,0);
  assert.equal(outcome.reason,'stale');
});
test('code generation cannot repeat a contradictory unmetered admission',async t=>{
  for(const evidence of [{accepted:true},{turnId:'already-sent'},{observed:{progress:true}}]){
    const {call,count}=fixture(t);
    const failed=await call('generate',null,{review:async()=>{
      throw Object.assign(new Error(),{started:false,stage:'inference',...evidence});
    }});
    assert.equal(failed.status,'failed');
    assert.equal(failed.newTurns,1);
    assert.equal(failed.calls[0].usage,null);
    assert.equal((await call('generate')).newTurns,0);
    assert.equal(count(),0);
  }
});
test('in-flight duplicate and lost usage do not authorize another turn',async t=>{
  const {root,call,task,read}=fixture(t);
  const result=await call('generate',null,{review:async()=>{
    const second=new Archive(root,'local');
    try{
      const other=await runCode(second,task,{action:'generate',check:checkCode,review:async()=>assert.fail()});
      assert.equal(other.status,'generating');assert.equal(other.newTurns,0);
    }finally{second.close();}
    throw Object.assign(new Error('sensitive'),{started:true,stage:'inference'});
  }});
  assert.equal(result.status,'failed');assert.equal(result.calls[0].usage,null);
  assert.equal((await call('generate')).newTurns,0);
  assert.equal(read(),bad);
  assert.doesNotMatch(JSON.stringify(result),/sensitive/);
});
test('reordered selections reuse one receipt and a stale project can only read its history',async t=>{
  const {task,call,a,write}=fixture(t);
  write('third.mjs','export const c=3');
  task.context.push('third.mjs');
  const one=await call('generate');
  task.context.reverse();
  const two=await call('generate');
  assert.equal(two.run,one.run);assert.equal(two.newTurns,0);
  write('third.mjs','stale');
  await assert.rejects(call('show'),error('PROJECT_CONFLICT'));
  const history=codeHistory(a,one.run);
  assert.equal(history.historical,true);assert.equal(history.changes,undefined);
  assert.equal(history.calls.length,1);
  assert.throws(()=>codeHistory(a,one.run,'wrong'),error('SCOPE_MISMATCH'));
});
test('confirmed pre-turn failure permits a later explicit request, never an automatic retry',async t=>{
  const {call,count}=fixture(t);
  const failure=await call('generate',null,{review:async()=>{throw Object.assign(new Error(),{stage:'account',started:false});}});
  assert.equal(failure.status,'not_started');
  assert.equal(failure.newTurns,0);
  assert.equal((await call('probe')).status,'not_started');
  assert.equal(count(),0);
  const next=await call('generate');
  assert.equal(next.status,'candidate');
  assert.equal(next.reason,undefined);assert.equal(count(),1);
});
test('invalid response or inconsistent metering is never accepted',async t=>{
  const {task,call,read}=fixture(t);
  for(const [i,response] of [{...answer(0),usage:null},{...answer(1),threadId:null},{...answer(2),text:'{'},answer(3,bad),
    {...answer(4),text:JSON.stringify({'sum.mjs':success,'other.mjs':'extra'})}].entries()){
    task.run='invalid-'+i;
    const r=await call('generate',null,{review:async()=>response});
    assert.equal(r.status,'failed');assert.equal(r.candidate,undefined);
    assert.equal((await call('generate')).newTurns,0);
    assert.equal(read(),bad);
  }
});
test('one explicit correction uses the failed body, with no hidden checks or raw stderr',async t=>{
  const {call,read}=fixture(t);
  const broken='export const sum=()=>0';
  const r=await call('generate',null,{review:async()=>answer(1,broken)});
  const failed=await call('verify',r.candidate);
  assert.equal(failed.status,'rejected');
  assert.equal((await call('generate')).newTurns,0);
  const result=await call('repair',r.candidate,{review:async({brief})=>{
    const input=JSON.parse(brief);
    assert.equal(input.source['sum.mjs'],broken);
    assert.equal(input.failure,'TEST_FAILED');
    assert.ok(!brief.includes('AssertionError'));
    return {...answer(2),text:JSON.stringify({'sum.mjs':[{old:broken,new:success}]})};
  }});
  assert.equal(result.calls.length,2);
  assert.equal(result.newTurns,1);
  assert.equal(result.previousCheck.code,'TEST_FAILED');
  await assert.rejects(call('verify',r.candidate),error('CANDIDATE_MISMATCH'));
  const denied=await call('verify',result.candidate,{check:async()=>verdict('TEST_FAILED')});
  assert.equal(denied.status,'rejected');
  await assert.rejects(call('repair',result.candidate),error('REPAIR_LIMIT'));
  assert.equal(read(),bad);
});
