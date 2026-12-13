import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {runCode} from './code.mjs';
import {Archive} from './store.mjs';
import {handoff,evaluator,pairs} from './code-schedule.mjs';

const outcome=code=>({code,ok:code==='PASS',elapsedMs:10});
test('only the same live archive, immutable scope, checker and fresh nonce can use a handoff',()=>{
  let clock=0;
  const archive={}, scope=['workspace','test','key','source','local'];
  const get=(a=archive,s=scope,check=outcome)=>handoff(a,s,check,()=>clock);
  const rejected=outcome('TEST_FAILED');
  get().keep(rejected);
  assert.equal(get({}).take(),undefined);
  assert.equal(get().take().reused,true);
  assert.equal(get().take(),undefined);
  get().keep(rejected);
  assert.equal(get(archive,[...scope,'extra']).take(),undefined);
  get().keep(rejected);
  assert.equal(get(archive,scope,()=>false).take(),undefined);
  for(const code of ['PASS','OUTPUT_LIMIT','TIMEOUT','ISOLATION','ABORTED','RUNTIME']){
    get().keep(outcome(code));
    assert.equal(get().take(),undefined);
  }
  get().keep(rejected);clock+=30001;
  assert.equal(get().take(),undefined);
  get().keep(rejected,'a');
  assert.equal(get().take('b'),undefined);
  get().keep(rejected,'a');clock+=120001;
  assert.equal(get().take('a'),undefined);
});
test('candidate checks cap concurrency, preserve declaration order, and prioritize environment errors',async()=>{
  const snapshot={test:'a',acceptance:['b','c','d'],targets:['x'],context:[]};
  let active=0,peak=0;
  const finished=[];
  const check=async({files,test})=>{
    assert.deepEqual(Object.keys(files),['x',test]);
    peak=Math.max(++active,peak);
    await wait(test==='a'?30:1);
    active--;finished.push(test);
    return outcome(test==='a'?'TEST_FAILED':'ISOLATION');
  };
  const evaluate=evaluator(snapshot,check,undefined,()=>{});
  const result=await evaluate({},'candidate');
  assert.deepEqual(finished,['b','a']);
  assert.equal(active,0);assert.equal(peak,2);
  assert.deepEqual(result.tests.map(t=>t.file),['a','b']);
  assert.equal(result.code,'ISOLATION');assert.equal(result.file,'b');
  assert.equal(result.ok,false);
});
test('one failed child does not leave an unjoined sibling or launch the next wave',async()=>{
  const end=[];
  await assert.rejects(pairs(['a','b','c'],async key=>{
    if(key==='a')throw new Error('stopped');
    await wait(5);
    end.push(key);
  },()=>false),/stopped/);
  assert.deepEqual(end,['b']);
});
function fixture(t) {
  const root=mkdtempSync(join(realpathSync.native(tmpdir()),'leanlink-latency-'));
  const archive=new Archive(root);
  const task={root,targets:['main.mjs'],test:'test.mjs',acceptance:['hidden.mjs'],task:'correct'};
  const write=(name,content)=>writeFileSync(join(root,name),content);
  for(const name of [...task.targets,task.test,...task.acceptance])write(name,'original');
  t.after(()=>{archive.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const calls=[];
  const check=async({files,test,preflight})=>{
    calls.push(preflight?'probe':files['main.mjs']+' '+test);
    return outcome(preflight||files['main.mjs']==='correct'?'PASS':'TEST_FAILED');
  };
  const review=async()=>({text:'{"main.mjs":"correct"}',threadId:'t',turnId:'u',usage:{input_tokens:2,cached_input_tokens:0,output_tokens:2}});
  const run=(action,candidate,overrides={})=>runCode(archive,task,{action,candidate,check,review,...overrides});
  return {run,calls,task,write,root,check};
}
test('single-use handoff checks all initial tests and apply always retests the original and all candidate suites',async t=>{
  const {run,calls}=fixture(t);
  assert.equal((await run('preview')).newTurns,0);
  assert.deepEqual(calls,[]);
  await run('baseline');
  const r=await run('generate');
  assert.equal(r.usedBaseline,true);
  const v=await run('verify',r.candidate);
  assert.ok(v.baseline.reused);
  assert.equal(v.status,'verified');
  const applied=await run('apply',r.candidate);
  assert.equal(applied.status,'applied');
  assert.ok(!applied.baseline.reused);
  const wave=['original test.mjs','correct test.mjs','correct hidden.mjs'];
  assert.deepEqual(calls,['original test.mjs','original hidden.mjs',...wave.slice(1),...wave]);
  assert.equal((await run('generate')).newTurns,0);
});
test('standalone generation still probes and changing a local test invalidates the preview handoff',async t=>{
  const {run,write,calls}=fixture(t);
  await run('baseline');
  write('hidden.mjs','updated');
  const r=await run('generate');
  assert.equal(r.usedBaseline,false);
  assert.deepEqual(calls,['original test.mjs','original hidden.mjs','probe']);
});
test('a broken holdout blocks the paid path even if the public test reproduces an error',async t=>{
  const {run}=fixture(t);
  const r=await run('baseline',undefined,{check:async({test})=>outcome(test==='test.mjs'?'TEST_FAILED':'TEST_SYNTAX')});
  assert.equal(r.status,'blocked');
  assert.equal(r.newTurns,0);
  assert.equal(r.baseline.file,'hidden.mjs');
});
for(const phase of ['preview','baseline'])test('changing a private test after '+phase+' requires a new confirmation',async t=>{
  const {run,write,calls}=fixture(t);
  const p=await run(phase);
  const before=calls.length;
  write('hidden.mjs','edited');
  await assert.rejects(run(phase==='preview'?'baseline':'generate',undefined,{expectedInput:p.input,review:()=>assert.fail()}),{code:'PROJECT_CONFLICT'});
  assert.equal(calls.length,before);
});
test('preview binds the task, role of each file and the private test set',async t=>{
  const {run,task,write,calls}=fixture(t);
  const {input}=await run('preview');
  const before=structuredClone(task);
  write('added.mjs','new check');
  for(const change of [{task:'a different task'},{acceptance:[]},{acceptance:['hidden.mjs','added.mjs']},
    {test:'hidden.mjs',acceptance:['test.mjs']},{run:'other'},{workspace:'new'}]){
    Object.assign(task,change);
    await assert.rejects(run('baseline',undefined,{expectedInput:input}),{code:'PROJECT_CONFLICT'});
    for(const key of Object.keys(change))delete task[key];
    Object.assign(task,before);
  }
  assert.equal(calls.length,0);
});
test('an additional holdout cannot inherit a previous baseline or publish a failed candidate',async t=>{
  const {run,write,task,root,calls}=fixture(t);
  await run('baseline');
  const r=await run('generate');
  write('local.mjs','rule');task.acceptance.push('local.mjs');
  const v=await run('verify',r.candidate);
  assert.ok(!v.baseline.reused);
  assert.equal(calls.filter(x=>x==='original test.mjs').length,2);
  const blocked=await run('apply',r.candidate,{check:async({files,test})=>
    outcome(files['main.mjs']==='original'?'TEST_FAILED':test==='hidden.mjs'?'ISOLATION':'PASS')});
  assert.equal(blocked.status,'blocked');
  assert.equal(readFileSync(join(root,'main.mjs'),'utf8'),'original');
});
test('an ambiguous paid patch is withheld, accounted for and never automatically retried',async t=>{
  const {run,write,root}=fixture(t);
  const original='x'.repeat(1600);
  write('main.mjs',original);
  let spent=0;
  const review=async()=>{spent++;return {text:'{"main.mjs":[{"old":"x","new":"y"}]}',threadId:'t',turnId:'u',usage:{input_tokens:42,cached_input_tokens:0,output_tokens:10}}};
  const r=await run('generate',null,{review});
  assert.equal(r.format,'patch');
  assert.equal(r.status,'failed');assert.equal(r.reason,'INVALID_CHANGES');
  assert.equal(r.calls[0].usage.output,10);
  assert.equal((await run('generate',null,{review})).newTurns,0);
  assert.equal(spent,1);assert.equal(readFileSync(join(root,'main.mjs'),'utf8'),original);
});
