import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Archive } from './store.mjs';
import { previewQuick, quickReview } from './quick.mjs';

const list=prefix=>Array.from({length:8},(_,i)=>prefix+' record '+i+' amount '+(i*21)).join('\n');
const text='联表核对\n【a】\n'+list('source')+'\n【b】\n'+list('target');
const task={text,auto:true};
const delta={...task,text:text.replace('source record 0','new source record 0')};
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'ll-routing-'));
  const a=new Archive(dir);
  const calls=[];
  t.after(()=>{a.close();rmSync(dir,{recursive:true,force:true,maxRetries:3});});
  const review=async (r,options)=>{
    const n=calls.push(r.step??'main');
    let text='done';
    if(!r.step){
      const schema=options.contract.schema.properties.results;
      const items=schema.required.map(step=>[step,{decision:'accepted',reason:'checked',
        ...(schema.properties[step].properties.quote?{quote:''}:{text:'done'})}]);
      text=JSON.stringify({final:'ok',results:Object.fromEntries(items)});
    }
    return {text,threadId:'t'+n,turnId:'r'+n,usage:{input_tokens:32,cached_input_tokens:4,output_tokens:2}};
  };
  const run=(t,expected)=>quickReview(a,t,{review,expected});
  return {a,dir,calls,run};
}

test('routing requires opt-in, substantive distinct slices and a feasible final request',t=>{
  const {a}=setup(t);
  const p=previewQuick(a,task);
  assert.equal(p.pair,true);
  assert.equal(p.routeReason,'two_lists');
  assert.equal(p.plannedTurns,3);
  assert.equal(p.newTurns,0);
  assert.equal(a.run(p.workspace,p.run),undefined);
  assert.equal(a.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='quick_reviews'").get(),undefined);
  for(const source of [
    {text:'--auto --pair\n'+text},
    {...task,text:'one unstructured job'},
    {...task,text:text+'\n【c】\nextra'},
    {...task,text:text.replaceAll('target','source')},
    {...task,text:'【a】\n'+list('left')+'\n【b】\nshort'},
    {...task,text:'【a】\n'+('repeat '.repeat(32)+'\n').repeat(7)+'【b】\n'+list('right')},
    {...task,text:'【a】\n\u200b\n【b】\n'+list('right')},
    {...task,text:text+'\n'+'"'.repeat(17100)},
  ]){
    const s=previewQuick(a,source);
    assert.equal(s.pair,false);
    assert.equal(s.plannedTurns,1);
  }
  assert.equal(previewQuick(a,{text:'【a】\nx\n【b】\ny',pair:true}).pair,true);
  for(const bad of [{auto:'true'},{auto:null},{pair:true},{maxTurns:4},{text:'【x】\n1\n【x】\n2'}])
    assert.throws(()=>previewQuick(a,{...task,...bad}),{code:'INVALID_ARGUMENT'});
});

test('auto respects limits before dispatch and uses an existing solo receipt on a later larger budget',async t=>{
  const {a,calls,run}=setup(t);
  await assert.rejects(run({...task,maxTurns:0}),{code:'TURN_LIMIT'});
  const limited={...task,maxTurns:2};
  const p=previewQuick(a,limited);
  assert.equal(p.routeReason,'budget');
  assert.equal(p.plannedTurns,1);
  assert.equal(p.pair,false);
  assert.equal(a.run(p.workspace,p.run),undefined);
  const first=await run(limited,p);
  assert.equal(first.routeReason,'budget');
  assert.equal(first.newTurns,1);
  assert.equal(first.status,'reviewed');
  const back=await run(task);
  assert.equal(back.run,first.run);
  assert.equal(back.routeReason,'replay');
  assert.equal(back.replayed,true);
  assert.equal(back.plannedTurns,0);
  assert.deepEqual(calls,['main']);
  await assert.rejects(run({text:task.text,pair:true,maxTurns:2}),{code:'TURN_LIMIT'});
  assert.equal(calls.length,1);
});

test('auto previews actual reusable readers, replay works at zero, and an explicit mode is preserved',async t=>{
  const {a,calls,run}=setup(t);
  const r=await run(task);
  assert.equal(r.newTurns,3);
  assert.equal(r.status,'reviewed');
  assert.equal(r.pair,true);
  assert.equal((await run({...task,maxTurns:0})).newTurns,0);
  const limited={...delta,maxTurns:2};
  const p=previewQuick(a,limited);
  assert.equal(p.plannedTurns,2);
  assert.equal(p.pair,true);
  assert.equal(previewQuick(a,{...limited,reuse:false}).pair,false);
  const d=await run(limited,p);
  assert.equal(d.newTurns,2);
  assert.deepEqual(d.reused.map(row=>row.step),['b']);
  const revised={...task,text:'new aggregate\n'+delta.text,maxTurns:1};
  const second=previewQuick(a,revised);
  assert.equal(second.plannedTurns,1);
  assert.equal(second.pair,true);
  assert.equal((await run(revised,second)).reused.length,2);
  assert.equal((await run({text})).pair,false);
  assert.deepEqual(calls,['a','b','main','a','main','main','main']);
});

test('a missing previewed cache entry cannot increase spend or change mode on confirmation',async t=>{
  const {a,calls,run}=setup(t);
  const r=await run(task);
  const p=previewQuick(a,delta);
  assert.equal(p.plannedTurns,2);
  a.submit({workspace:r.workspace,run:r.run,expectedVersion:1,opId:'revision',text:'revision'});
  await assert.rejects(run(delta,p),{code:'PLAN_CHANGED'});
  await assert.rejects(run({...delta,maxTurns:2},p),{code:'PLAN_CHANGED'});
  assert.equal(a.run(p.workspace,p.run),undefined);
  assert.equal(a.run(p.workspace,previewQuick(a,{text:delta.text}).run),undefined);
  assert.equal(calls.length,3);
});

test('a named run cannot silently change text or omit the previewed budget',async t=>{
  const {a,calls,run}=setup(t);
  const input={...task,run:'manual'};
  const p=previewQuick(a,input);
  await assert.rejects(run({...input,text:delta.text},p),{code:'PLAN_CHANGED'});
  await assert.rejects(run(input,{...p,plannedTurns:undefined}),{code:'PLAN_CHANGED'});
  assert.equal(a.run(p.workspace,p.run),undefined);
  assert.equal(calls.length,0);
});

test('an auto failure is terminal with no paid fallback, even with a smaller budget',async t=>{
  const {a,run,calls}=setup(t);
  let attempts=0;
  const first=await quickReview(a,task,{review:async()=>{
    attempts++;throw Object.assign(new Error('stop'),{started:true});
  }});
  assert.equal(first.status,'incomplete');
  assert.equal(attempts,1);
  const r=await run({...task,maxTurns:1});
  assert.equal(r.status,'incomplete');
  assert.equal(r.replayed,true);
  assert.equal(calls.length,0);
});

test('CLI auto preview reads stdin and never registers a task',t=>{
  const {a,dir}=setup(t);
  const cmd=(...args)=>spawnSync(process.execPath,[join(import.meta.dirname,'quick.mjs'),'--auto','--preview',...args],{
    env:{...process.env,CODEX_LEANLINK_HOME:dir,CODEX_LEANLINK_WORKSPACE:'unit'},
    input:text,encoding:'utf8',timeout:20000,windowsHide:true,
  });
  const first=cmd();
  assert.equal(first.status,0,first.stderr);
  const plan=JSON.parse(first.stdout);
  assert.equal(plan.pair,true);
  assert.equal(plan.plannedTurns,3);
  assert.deepEqual(JSON.parse(cmd('--patient').stdout),plan);
  assert.equal(a.run(plan.workspace,plan.run),undefined);
  assert.equal(JSON.parse(cmd('--max-turns','2').stdout).plannedTurns,1);
  assert.equal(cmd('--pair').status,1);
});
