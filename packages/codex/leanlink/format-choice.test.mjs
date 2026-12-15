import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Archive} from './store.mjs';
import {createPairFlow} from './flow.mjs';

const workspace='format-test';
const task=i=>({summary:'Total '+i,left:'A'+i+' 10',right:'B'+i+' 10',parallel:false,structured:'auto'});
const policy={maxTurns:3,requirePair:true};
function setup(t){
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-format-'));
  const calls=[];
  let reader=900,main=900;
  const flow=createPairFlow({workspace,home:temp.path,review:async({step,structured,brief})=>{
    const id=calls.push({step:step??'main',structured:!!structured});
    if(brief.includes('fault'))throw Object.assign(new Error('mock'),{started:false});
    const ok={decision:'accepted',reason:'checked',quote:''};
    const text=step?(structured?JSON.stringify({answer:'10',check:'10',exceptions:[]}):'10'):
      JSON.stringify({results:{L:ok,R:ok},final:'20'});
    return {text,threadId:'t'+id,turnId:'v'+id,
      usage:{input_tokens:step?reader:main,output_tokens:100,cached_input_tokens:0}};
  }});
  async function seed(structured,input,{readerInput=900,mainInput=900}={}){
    reader=readerInput;
    main=mainInput;
    const receipt=await flow.run({...input,structured},{maxTurns:3});
    assert(receipt.deliverable);
  }
  t.after(()=>{flow.close();temp.remove();});
  return {flow,calls,seed,home:temp.path};
}

test('auto previews are read-only and explain cold or fixed-format choices',t=>{
  const {flow,calls,home}=setup(t);
  const input=task(1),plan=flow.preview(input);
  assert.equal(plan.format.reason,'history');
  assert.equal(plan.format.selected,'text');
  assert.deepEqual(flow.estimate(input,policy).format,plan.format);
  assert.deepEqual(flow.preview({...input,count:2}).format,{selected:'vector',reason:'vector'});
  for(const structured of [true,false])assert.equal(flow.preview({...input,structured}).format,undefined);
  assert.deepEqual(calls,[]);
  const a=new Archive(home,workspace);
  try{assert.equal(a.db.prepare('SELECT count(*) AS n FROM runs').get().n,0);}
  finally{a.close();}
});

for(const structured of [false,true]){
  test('one-sided history cannot select structured at the same budget, seeded structured='+structured,async t=>{
    const {flow,calls,seed}=setup(t);
    for(let i=1;i<=3;i++)await seed(structured,task(i),{readerInput:structured?400:2400});
    const input=task(9),p=flow.estimate(input,policy);
    assert.equal(p.format.structured.calls,3);
    assert.equal(p.format.text.calls,3);
    // The old lower-estimate rule selected structured for these same quotes.
    assert(p.format.structured.tokens<p.format.text.tokens*0.9);
    assert.equal(p.format.selected,'text');
    assert.equal(p.format.reason,'history');
    assert.deepEqual(flow.preview(input).format,p.format);
    const receipt=await flow.run(input,{expected:p,maxTurns:3});
    assert(receipt.deliverable);
    assert.deepEqual(receipt.format,p.format);
    assert.equal(calls.length,12);
    assert(calls.slice(-3,-1).every(c=>!c.structured));
  });

  test('verified reuse wins over a cheaper extra call, seeded structured='+structured,async t=>{
    const {flow,calls,seed}=setup(t);
    await seed(structured,task(1),{readerInput:5000});
    const input={...task(1),right:'B2 10'};
    const selected=structured?'structured':'text',other=structured?'text':'structured';
    const {format}=flow.preview(input);
    assert.equal(format.selected,selected);
    assert.equal(format.reason,'reuse');
    assert.equal(format[selected].calls,2);
    assert.equal(format[other].calls,3);
    assert(format[selected].tokens>format[other].tokens);
    assert.throws(()=>flow.preview(input,{maxTurns:1}),{code:'TURN_LIMIT'});
    assert.equal(flow.estimate(input,{requirePair:true,maxTurns:1}).cost.route,'blocked');
    const plan=flow.preview(input,{maxTurns:2});
    assert.equal(plan.format.reason,'budget');
    assert.equal(plan.format.selected,selected);
    assert.equal((await flow.run(input,{maxTurns:2,expected:plan})).newTurns,2);
    assert.deepEqual(calls.slice(3).map(c=>c.step),['R','main']);
  });

  test('equal reuse compares the whole remaining review, cheaper structured='+structured,async t=>{
    const {flow,calls,seed}=setup(t);
    for(const mode of [true,false]){
      // The cheaper reader needs a much more expensive main review.
      const inputs=mode===structured?{readerInput:900,mainInput:600}:{readerInput:700,mainInput:1500};
      for(let i=1;i<=3;i++)await seed(mode,task(i),inputs);
    }
    const input={...task(1),right:task(9).right};
    const plan=flow.estimate(input,{requirePair:true,maxTurns:2});
    assert.equal(plan.format.text.calls,2);
    assert.equal(plan.format.structured.calls,2);
    assert.equal(plan.format.selected,structured?'structured':'text');
    assert.equal(plan.format.reason,'tokens');
    assert.deepEqual(plan.reusedSteps,['L']);
    const receipt=await flow.run(input,{maxTurns:2,expected:plan});
    assert(receipt.deliverable);
    assert.equal(receipt.newTurns,2);
    assert.deepEqual(calls.slice(18).map(c=>c.step),['R','main']);
    assert.equal(calls[18].structured,structured);
  });

  test('failed receipts prevent an automatic paid fallback, structured='+structured,async t=>{
    const {flow,calls}=setup(t);
    const input={...task(1),left:'fault'};
    assert.equal((await flow.run({...input,structured},{maxTurns:3})).deliverable,false);
    const before=calls.length;
    const plan=flow.preview(input,{maxTurns:0});
    assert.equal(plan.format.reason,'receipt');
    assert.equal(plan.format.selected,structured?'structured':'text');
    const replay=await flow.run(input,{expected:plan,maxTurns:3});
    assert.equal(replay.newTurns,0);
    assert.equal(replay.deliverable,false);
    assert.equal(calls.length,before);
  });
}

test('require reader history only when actually dispatching readers',async t=>{
  const {flow,seed}=setup(t);
  for(const structured of [false,true]){
    for(let i=1;i<=3;i++)await seed(structured,{...task(1),summary:'Total '+i},
      {mainInput:structured?700:1800});
  }
  const fresh=flow.estimate(task(9),policy);
  assert.equal(fresh.cost.samples.main,3);
  assert.equal(fresh.cost.samples.reader,2);
  assert.equal(fresh.format.reason,'history');
  assert.equal(fresh.format.selected,'text');
  const edit=flow.preview({...task(1),summary:'Total 9'});
  assert.equal(edit.plannedTurns,1);
  assert.equal(edit.format.reason,'tokens');
  assert.equal(edit.format.selected,'structured');
});

test('enough history and a clear saving can switch formats only after renewed confirmation',async t=>{
  const {flow,seed,calls}=setup(t);
  const input=task(9),before=flow.preview(input);
  for(let i=1;i<=3;i++){
    await seed(false,task(i),{readerInput:1600});
    await seed(true,task(i),{readerInput:600});
    if(i<3)assert.equal(flow.preview(input).format.reason,'history');
  }
  const plan=flow.estimate(input,policy);
  assert.equal(plan.format.selected,'structured');
  assert.equal(plan.format.reason,'tokens');
  assert.equal(plan.cost.managed.tokens,plan.format.structured.tokens);
  await assert.rejects(flow.run(input,{maxTurns:3,expected:before}),{code:'PLAN_CHANGED'});
  assert.equal(calls.length,18);
  assert((await flow.run(input,{maxTurns:3,expected:plan})).deliverable);
  assert.equal(calls.length,21);
  assert(calls.slice(-3,-1).every(c=>c.structured));
});

for(const [price,discount] of [[900,75],[200,48]]){
  test('a small saving stays text even with calibrated samples, discount='+discount,async t=>{
    const {flow,seed}=setup(t);
    for(const structured of [false,true]){
      for(let i=1;i<=3;i++)await seed(structured,task(i),
        {readerInput:price-(structured?discount:0),mainInput:price});
    }
    const {format}=flow.preview(task(9));
    const saving=format.text.tokens-format.structured.tokens;
    assert(saving>0);
    if(price===900)assert(saving>100 && saving<format.text.tokens/10);
    else assert(saving<100 && saving>format.text.tokens/10);
    assert.equal(format.reason,'margin');
    assert.equal(format.selected,'text');
  });
}
