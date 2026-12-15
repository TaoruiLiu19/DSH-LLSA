import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatReceipt, interactive } from './review.mjs';

test('environment check uses only fixed probes, reports each runtime and rejects an unisolated pass',async()=>{
  for(const blocked of [true,false]){
    const seen=[],lines=[];
    const r=await interactive({input:Readable.from(['9\n1\nnever send\n/run\n']),log:line=>lines.push(line),
      review:()=>assert.fail(),execute:()=>assert.fail(),check:async({test,preflight,files})=>{
        assert.equal(preflight,true);
        assert.deepEqual(files,{[test]:''});
        seen.push(test);
        return {ok:true,code:'PASS',isolation:blocked&&test==='probe.py'?undefined:'mxc-required'};
      }});
    assert.deepEqual(seen,['probe.mjs','probe.py']);
    assert.equal(r.newTurns,0);
    assert.equal(r.status,blocked?'blocked':'ready');
    assert.equal(r.checks[0].ok,true);
    assert.equal(r.checks[1].ok,!blocked);
    assert.equal(lines.some(line=>line.includes('Windows 桌面')),blocked);
  }
});
test('the launcher requires an explicit send line, preserves multiline input and never infers a paid pair from pasted content', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'leanlink-ui-'));
  const old=process.env.CODEX_LEANLINK_HOME;
  process.env.CODEX_LEANLINK_HOME=dir;
  t.after(()=>{
    if (old===undefined) delete process.env.CODEX_LEANLINK_HOME;
    else process.env.CODEX_LEANLINK_HOME=old;
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  const jobs=[];
  async function go(text){
    return interactive({input:Readable.from([text]),log:()=>{},review:async(a,task)=>{
      jobs.push(task);
      return {status:'incomplete',reason:'unit-test'};
    }});
  }
  await go('1\r\nnot sent\r\n');
  assert.equal(jobs.length,0);
  await go('1\r\n【a】\r\n🍊\r\n【b】\r\n002\r\n/run\r\n');
  await go('invalid\n2\n【a】\nx\n【b】\ny\n/run\n');
  assert.equal(jobs.length,2);
  assert.equal(jobs[0].pair,false);
  assert.equal(jobs[0].text,'【a】\n🍊\n【b】\n002');
  assert.equal(jobs[1].pair,true);
  await go('3\n【a】\nnew\n【b】\nold\n/run\n');
  assert.equal(jobs[2].pair,true);
  assert.equal(jobs[2].maxTurns,2);
});

test('a two-reader task with just one new turn explains reused checks',()=>{
  const receipt=formatReceipt({pair:true,status:'reviewed',workspace:'w',run:'r',coverage:{complete:true},
    reused:[{step:'amount'},{step:'flag'}],results:[],calls:[{usage:{input:10,cached:0,output:15}}]});
  assert.match(receipt,/amount、flag/);
  assert.match(receipt,/分审答案/);
  assert.match(receipt,/1 次模型调用/);
});

test('auto mode previews the plan and waits for a separate confirmation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'leanlink-auto-ui-'));
  const old=process.env.CODEX_LEANLINK_HOME;
  process.env.CODEX_LEANLINK_HOME=dir;
  t.after(()=>{
    if(old===undefined)delete process.env.CODEX_LEANLINK_HOME;
    else process.env.CODEX_LEANLINK_HOME=old;
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  const rows=prefix=>Array.from({length:8},(_,i)=>prefix+' record amount '+i).join('\n');
  const lines='5\n【a】\n'+rows('first')+'\n【b】\n'+rows('second')+'\n/run\n';
  const jobs=[],logs=[];
  const go=text=>interactive({input:Readable.from([text]),log:s=>logs.push(s),
    review:async(a,task,{expected})=>{
      jobs.push({task,expected});
      return {status:'incomplete',reason:'unit-test'};
    }});
  await go(lines);
  await go(lines+'yes\n');
  assert.equal(jobs.length,0);
  assert.ok(logs.some(s=>s.includes('新增最多 3 次模型调用')));
  await go(lines+'/confirm\n');
  assert.equal(jobs[0].task.auto,true);
  assert.equal(jobs[0].expected.pair,true);
  assert.equal(jobs[0].expected.plannedTurns,3);
  await go('5\nsimple task\n/run\n/confirm\n');
  assert.equal(jobs[1].expected.plannedTurns,1);
  assert.equal(jobs.length,2);
});

test('report keeps rejection, unknown spend and historical replay visible',()=>{
  const text=formatReceipt({status:'reviewed',workspace:'a',run:'b',replayed:true,historical:true,
    coverage:{complete:false},final:'\x1b[31mtest',results:[{step:'id',reason:'wrong',decision:'rejected',ref:'ll1:a'}],
    calls:[{usage:null}]});
  assert.doesNotMatch(text,/\x1b/);
  for(const word of ['退回','没有调用模型','旧记录','无法确认'])assert.ok(text.includes(word));
});
