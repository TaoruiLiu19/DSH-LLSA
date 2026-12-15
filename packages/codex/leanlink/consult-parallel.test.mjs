import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { Archive } from './store.mjs';
import { consult } from './consult.mjs';

const scope = { workspace:'bench', run:'pair' };
const branches = ['left','right'].map(step=>({step,brief:'check '+step}));
const task = { ...scope, text:'same input', branches };
const usage = {input_tokens:100,cached_input_tokens:75,output_tokens:10};
const reply = step => ({text:step,threadId:step,turnId:'turn-'+step,usage});
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'll-parallel-'));
  const archive = new Archive(root,scope.workspace);
  t.after(()=>{
    archive.close();
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  return archive;
}

// In this isolated test file the real reviewer uses an in-process transport.
// The hook replaces only the two imports that could launch a Codex process.
let open;
export const connect = (...args) => open(...args);
export const temporaryTextProfile = async () => undefined;
test('production dispatch waits for turn acceptance then overlaps both structured reviews and records their timing', async t=>{
  const a=fixture(t);
  const patched=new Set();
  const hooks=registerHooks({
    resolve(specifier,context,next){
      if(context.parentURL?.endsWith('/continuation/reviewer.mjs') &&
         ['./app-server.mjs','./text-profile.mjs'].includes(specifier)){
        patched.add(specifier);
        return {url:import.meta.url,shortCircuit:true};
      }
      return next(specifier,context);
    },
  });
  t.after(()=>hooks.deregister());
  await import('../continuation/reviewer.mjs');
  assert.equal(patched.size,2);
  const firstStarted=Promise.withResolvers(),accept=Promise.withResolvers(),secondStarted=Promise.withResolvers();
  const done=Promise.withResolvers(),order=[],schemas=[];
  let opened=0;
  open=()=>{
    const i=++opened;
    order.push('open'+i);
    return {
      initialize: async()=>{},
      checkWorkspaceAccount: async()=>'chatgpt',
      async run({schema},events,previous,{onAccepted}){
        schemas.push(schema.properties.values.maxItems);
        if(i===1){
          firstStarted.resolve();
          await accept.promise;
        }
        events.push({method:'turn/start'});
        order.push('accept'+i);
        await onAccepted();
        if(i===1)await done.promise;
        else secondStarted.resolve();
        order.push('finish'+i);
        return {message:JSON.stringify({values:[i,-i],reason:'checked'}),usage,thread_total_usage:usage,
          threadId:'thread'+i,turnId:'turn'+i};
      },
      close:async()=>{},
    };
  };
  const input={...task,branches:branches.map(r=>({...r,count:2}))};
  const pending=consult(a,input);
  await firstStarted.promise;
  await tick();
  assert.equal(opened,1);
  accept.resolve();
  await secondStarted.promise;
  await tick();
  assert.deepEqual(order,['open1','accept1','open2','accept2','finish2']);
  assert.equal(a.lookup(scope).entries.length,1);
  assert.equal((await consult(a,input)).status,'unconfirmed');
  done.resolve();
  const r=await pending;
  assert.deepEqual(schemas,[2,2]);
  assert.equal(r.status,'ready');
  assert.equal(r.newTurns,2);
  assert.deepEqual(r.results.map(v=>v.text),['[1,-1]\nchecked','[2,-2]\nchecked']);
  const [first,second]=r.results.map(v=>v.timing);
  assert.ok(first.acceptedMs<=second.startMs && second.acceptedMs<=second.endMs && second.endMs<=first.endMs);
  const replay=await consult(a,input,{parallel:false});
  assert.equal(replay.newTurns,0);
  assert.deepEqual(replay.results,r.results);
  assert.equal(opened,2);

  // Failed account verification is terminal before turn/start. The quick
  // client should not spend another reader's budget even in parallel mode.
  let attempts=0;
  open=()=>{
    attempts++;
    return {initialize:async()=>{},checkWorkspaceAccount:async()=>'apiKey',close:async()=>{}};
  };
  const early=await consult(a,{...input,run:'preflight'},{stopOnIncomplete:true,parallel:true});
  assert.equal(attempts,1);
  assert.equal(early.newTurns,0);
  assert.equal(early.results[0].stage,'account');
  assert.equal(early.results[1].error,'skipped');

  await t.test('patient mode preserves the built-in admission gate and extends all three reviews',async()=>{
    const {quickReview}=await import('./quick.mjs');
    const limits=[],gate=Promise.withResolvers(),waiting=Promise.withResolvers(),overlap=Promise.withResolvers();
    open=(_cwd,{turnTimeout})=>{
      const i=limits.push(turnTimeout);
      return {
        initialize:async()=>{},checkWorkspaceAccount:async()=>'chatgpt',close:async()=>{},
        async run({schema},events,previous,{onAccepted}){
          if(i===1){waiting.resolve();await gate.promise;}
          events.push({method:'turn/start'});
          await onAccepted();
          if(i===1)await overlap.promise;
          if(i===2)overlap.resolve();
          const data=schema.properties.final?
            {L_ok:true,L_check:'verified left',L_quote:'',R_ok:true,R_check:'verified right',R_quote:'',final:'done'}:
            {answer:'ok'};
          if(schema.properties.final){
            assert.deepEqual(schema.required,Object.keys(data));
            assert.equal(schema.properties.L_ok.type,'boolean');
          }
          return {message:JSON.stringify(data),usage,thread_total_usage:usage,
            threadId:'patient-'+i,turnId:'patient-turn-'+i};
        },
      };
    };
    const task={workspace:scope.workspace,pair:true,parallel:true,text:'check\n【L】\nleft\n【R】\nright'};
    const pending=quickReview(a,task,{patient:true});
    await waiting.promise;
    await tick();
    assert.deepEqual(limits,[210_000]);
    gate.resolve();
    assert.equal((await pending).final,'done');
    assert.deepEqual(limits,[210_000,210_000,210_000]);
  });
});

test('bounded mode is serial by default, opt-in can overlap, and forced serial preserves early stopping',async t=>{
  const a=fixture(t);
  let calls=0;
  const review=async()=>{calls++;throw Object.assign(new Error(),{started:true,usage})};
  await assert.rejects(consult(a,task,{parallel:'yes',review}),{code:'INVALID_ARGUMENT'});
  assert.equal(a.run(scope.workspace,scope.run),undefined);
  const bounded=await consult(a,task,{stopOnIncomplete:true,review});
  assert.equal(bounded.newTurns,1);
  assert.equal(bounded.results[1].error,'skipped');
  assert.equal(calls,1);
  const early=await consult(a,{...task,run:'early'},{parallel:true,stopOnIncomplete:true,review});
  assert.equal(early.newTurns,1);
  assert.equal(early.results[1].error,'skipped');
  assert.equal(calls,2);
  const truncated=await consult(a,{...task,run:'long'},{parallel:true,stopOnIncomplete:true,
    review:async()=>({...reply('left'),text:'a'.repeat(1201)})});
  assert.equal(truncated.newTurns,1);
  assert.equal(truncated.results[1].error,'skipped');
  const order=[];
  const serial=await consult(a,{...task,run:'ordered'},{parallel:false,review:async({step})=>{
    order.push('start '+step);
    await tick();
    order.push('end '+step);
    return reply(step);
  }});
  assert.deepEqual(order,['start left','end left','start right','end right']);
  assert.equal(serial.newTurns,2);
  const waiting=Promise.withResolvers(),finished=Promise.withResolvers();
  const p=consult(a,{...task,run:'explicit'},{stopOnIncomplete:true,parallel:true,review:async({step})=>{
    if(step==='left')await finished.promise;
    else waiting.resolve();
    return reply(step);
  }});
  await waiting.promise;
  finished.resolve();
  assert.equal((await p).status,'ready');
});

test('out-of-order failure joins its sibling, charges only started turns and never retries on replay',async t=>{
  const a=fixture(t),hold=Promise.withResolvers(),started=Promise.withResolvers();
  const calls=[];
  const review=async({step})=>{
    calls.push(step);
    if(step==='left'){
      await hold.promise;
      return reply(step);
    }
    started.resolve();
    throw Object.assign(new Error(),{started:true,usage,setupRetryable:true});
  };
  const pending=consult(a,task,{review,stopOnIncomplete:true,parallel:true});
  await started.promise;
  await tick();
  assert.equal(a.lookup(scope).entries.length,1);
  assert.equal((await consult(a,task,{review})).status,'unconfirmed');
  hold.resolve();
  const r=await pending;
  assert.equal(r.newTurns,2);
  assert.equal(r.status,'partial');
  assert.equal(r.results[0].text,'left');
  assert.equal(r.results[1].error,'review_failed');
  assert.equal(r.results[1].usage.output,10);
  assert.equal((await consult(a,task,{review})).newTurns,0);
  assert.deepEqual(calls,['left','right']);
});

test('a revision during overlapping work prevents both results from being published',async t=>{
  const a=fixture(t),hold=Promise.withResolvers(),both=Promise.withResolvers();
  const pending=consult(a,task,{review:async({step})=>{
    if(step==='right')both.resolve();
    await hold.promise;
    return reply(step);
  }});
  await both.promise;
  a.submit({...scope,opId:'change',expectedVersion:1,text:'different input'});
  hold.resolve();
  const r=await pending;
  assert.equal(r.status,'stale');
  assert.equal(r.newTurns,2);
  assert.ok(r.results.every(row=>!row.ref&&!row.text&&row.usage.output===10));
  assert.ok(a.lookup(scope).entries.every(row=>row.kind!=='result'));
});

test('cancellation before the second dispatch stops it, cancellation in flight joins and meters both',async t=>{
  for(const stage of ['before','after']){
    const a=fixture(t),ctrl=new AbortController(),both=Promise.withResolvers();
    const pending=consult(a,task,{signal:ctrl.signal,review:async({step,signal})=>{
      if(step==='right')both.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      return reply(step);
    }});
    if(stage==='after')await both.promise;
    ctrl.abort();
    const r=await pending;
    assert.equal(r.status,'failed');
    assert.equal(r.newTurns,stage==='after'?2:1);
    assert.ok(r.results.every(row=>row.error==='cancelled'&&!row.ref));
    assert.equal(r.results.filter(row=>row.usage?.output===10).length,r.newTurns);
  }
});
