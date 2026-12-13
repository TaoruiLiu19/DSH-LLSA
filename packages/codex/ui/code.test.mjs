import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {mkdtempSync,realpathSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {interactive} from './review.mjs';
import {runCode} from '../leanlink/code.mjs';
import {checkCode} from '../leanlink/code-check.mjs';
import {cli,describeCode} from './code.mjs';

function fixture(t){
  const home=mkdtempSync(join(realpathSync.native(tmpdir()),'ll-ui-code-'));
  const prior=process.env.CODEX_LEANLINK_HOME;
  process.env.CODEX_LEANLINK_HOME=home;
  t.after(()=>{
    if(prior===undefined)delete process.env.CODEX_LEANLINK_HOME;
    else process.env.CODEX_LEANLINK_HOME=prior;
    rmSync(home,{recursive:true,force:true,maxRetries:3});
  });
  const target=join(home,'a.mjs');
  writeFileSync(target,'export const n=1');
  writeFileSync(join(home,'t.mjs'),"import {n} from './a.mjs'; import assert from 'node:assert';assert.equal(n,2);console.log('PASS')");
  const actions=[],logs=[];
  const go=commands=>interactive({input:Readable.from(['4\r\n'+home+'\r\na.mjs\r\nt.mjs\r\n\r\n输出正确值\r\n'+commands]),
    log:m=>logs.push(m),execute:(a,task,options)=>{
      actions.push(options.action);
      return runCode(a,task,{...options,check:checkCode,review:async()=>({
        threadId:'t',turnId:'u',usage:{input_tokens:111,cached_input_tokens:0,output_tokens:7},
        text:JSON.stringify({'a.mjs':'export const n=2'}),
      })});
    }});
  return {go,actions,logs,home,target};
}
test('menu 4 separates preview, reproduction, source review, checks and explicit writes',async t=>{
  const {go,actions,logs,target}=fixture(t);
  await go('cancel\n');
  assert.deepEqual(actions,['preview']);
  const receipt=await go('/run\n/check\n/apply\n');
  assert.equal(receipt.status,'applied');
  assert.equal(readFileSync(target,'utf8'),'export const n=2');
  assert.deepEqual(actions.slice(1),['preview','baseline','generate','show','verify','apply']);
  assert.equal(logs.filter(s=>s.includes('export const n=2')).length,1);
  assert.ok(logs.some(s=>s.includes('export const n=2')));
  const saved=await cli(['--history',receipt.run]);
  assert.equal(saved.historical,true);
  assert.equal(saved.changes,undefined);
});
test('menu does not generate for an already passing task or treat text as consent to apply',async t=>{
  const {go,actions,target}=fixture(t);
  writeFileSync(target,'export const n=2');
  assert.equal((await go('/run\n')).status,'not_reproduced');
  assert.deepEqual(actions,['preview','baseline']);
  writeFileSync(target,'export const n=1');
  assert.equal((await go('/run\n/apply\n')).status,'candidate');
  assert.equal(readFileSync(target,'utf8'),'export const n=1');
});
test('CLI preview is offline by default, and a blocked receipt indicates the actual failure stage',async t=>{
  const {home}=fixture(t);
  const r=await cli(['--root',home,'--target','a.mjs','--test','t.mjs','--task','test']);
  assert.equal(r.newTurns,0);assert.equal(r.probe.isolation,'mxc-required');
  if(!r.probe.ok)assert.equal(r.status,'blocked');
  const msg=describeCode({...r,status:'blocked',probe:{ok:false,code:'PREFLIGHT',detail:'RUNTIME'},check:{code:'PASS'}});
  assert.match(msg,/PREFLIGHT.*RUNTIME/);assert.doesNotMatch(msg,/PASS/);
});
