import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTaskFile } from './input.mjs';
import { interactive } from './review.mjs';
import { Archive } from '../leanlink/store.mjs';
import { quickReview } from '../leanlink/quick.mjs';

function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'ll-输入 路径-'));
  const prior={CODEX_LEANLINK_HOME:process.env.CODEX_LEANLINK_HOME,CODEX_LEANLINK_WORKSPACE:process.env.CODEX_LEANLINK_WORKSPACE};
  const workspace='ux';
  Object.assign(process.env,{CODEX_LEANLINK_HOME:home,CODEX_LEANLINK_WORKSPACE:workspace});
  t.after(()=>{
    for(const [k,v] of Object.entries(prior)){
      if(v===undefined)delete process.env[k];else process.env[k]=v;
    }
    rmSync(home,{recursive:true,force:true,maxRetries:3});
  });
  const jobs=[];
  const put=(name,content)=>{const path=join(home,name);writeFileSync(path,content);return path;};
  const go=async (source,opts={})=>{
    const lines=[];
    const result=await interactive({input:Readable.from([source]),log:x=>lines.push(x),review:async(a,task,{expected})=>{
      jobs.push({task,expected});return {status:'incomplete',reason:'unit-test'};
    },resumeQuick:()=>assert.fail('no implicit recovery'),...opts});
    return {log:lines.join('\n'),result};
  };
  return {workspace,home,go,put,jobs};
}

test('Enter and Chinese help show the low-cost route and cannot submit on EOF or arbitrary input', async t=>{
  const {go,jobs}=fixture(t);
  const task='？\r\n\r\n一段\r\n/run\r\n';
  for(const a of ['','yes\n','/serial\n','/confirm \n','/run\n/confirm\n']){
    const {log}=await go(task+a);
    assert.match(log,/【a】/);
    assert.match(log,/新增最多 1 次/);
    assert.match(log,/已取消/);
  }
  assert.equal(jobs.length,0);
  await go(task+'/confirm\n');
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].task.auto,true);
  assert.equal(jobs[0].expected.pair,false);
});

test('quoted UTF-8 file with BOM, embedded commands and a one-line question uses one immutable snapshot',async t=>{
  const {go,put,jobs}=fixture(t);
  const content='001,单据\r\n/run\r\n/confirm\r\n';
  const path=put('会议 & 记录 1.CSV','\ufeff'+content);
  const input='8\n"'+path+'"\n取出单号\n';
  await go(input);
  await go(input+'/cancel\n');
  assert.equal(jobs.length,0);
  let changed=false;
  await go(input+'/confirm\n',{log:line=>{
    if(line.includes('新增最多')){changed=true;writeFileSync(path,'changed');}
  }});
  assert.ok(changed);
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].task.text,'取出单号\n\n'+content);
  assert.equal(jobs[0].expected.plannedTurns,1);
  assert.ok(!jobs[0].task.text.includes(path));
});

test('file mode rejects unsupported sources, binary, blank or invalid UTF-8 data locally',async t=>{
  const {go,put,jobs}=fixture(t);
  for(const src of ['not-absolute.txt','\\\\server\\share\\data.txt',put('x.exe','a'),put('x.md','\ufeff\u200b'),
    put('x.txt','a\0b'),put('na.log',Buffer.from([0xff,0xfe,0x88])),put('large.json','a'.repeat(24004))])
    await assert.rejects(go('8\n'+src+'\nread\n/confirm\n'),{code:'TEXT_INPUT'});
  assert.equal(jobs.length,0);
});

test('UTF-8 limit includes the question, excludes BOM, and counts pasted line breaks',async t=>{
  const {go,put,jobs}=fixture(t);
  const s='汉'.repeat(8000);
  const path=put('x.md','\ufeff'+s);
  assert.equal(readTaskFile(path).bytes,24000);
  await go("8\n'"+path+"'\n\n/confirm\n");
  await assert.rejects(go('8\n'+path+'\nx\n/confirm\n'),{code:'TEXT_INPUT'});
  await assert.rejects(go('1\n'+s+'\n\n/run\n'),{code:'TEXT_INPUT'});
  assert.equal(jobs.length,1);
});

test('serial authorization is only offered for a fresh two-reader preview',async t=>{
  const {go,jobs}=fixture(t);
  const rows=k=>Array.from({length:6},(_,i)=>k+' unique monthly record '+i).join('\n');
  const text='\n【a】\n'+rows('first')+'\n【b】\n'+rows('other')+'\n/run\n';
  const {log}=await go(text+'/serial\n');
  assert.match(log,/串行/);
  assert.equal(jobs[0].expected.plannedTurns,3);
  assert.equal(jobs[0].task.parallel,false);
  await go(text+'/confirm\n');
  assert.equal(jobs[1].task.parallel,true);
});

test('empty history and malformed recovery selections do not preview or send anything',async t=>{
  const {go,jobs}=fixture(t);
  const {log}=await go('7\nr1\n/confirm\n',{previewResume:()=>assert.fail()});
  assert.match(log,/暂无/);
  assert.equal(jobs.length,0);
});

test('r1 from history needs explicit recovery approval and uses the selected ID and ticket',async t=>{
  const {workspace,home,go,jobs}=fixture(t);
  const db=new Archive(home,workspace);
  const text='题面\n【a】\nleft\n【b】\nright';
  const run='old-run';
  try{
    await quickReview(db,{workspace,run,text,pair:true},{review:async({step})=>{
      if(step==='a')return {text:'A',threadId:'thread',turnId:'turn',usage:{input_tokens:20,cached_input_tokens:2,output_tokens:3}};
      throw Object.assign(new Error('deadline'),{started:true,stage:'stopped',reason:'deadline'});
    }});
  }finally{db.close();}
  const input='7\nr0\n99\nr1\n';
  for(const end of ['','yes\n','/serial\n']){
    const {log}=await go(input+end);
    assert.match(log,/原缺失分支 b/);
    assert.match(log,/新增最多 2 次/);
    assert.match(log,/用量无法确认/);
  }
  let args;
  await go(input+'/confirm\n',{resumeQuick:async(a,plan)=>{
    args=plan;
    return {workspace,run,status:'incomplete',calls:[]};
  }});
  assert.equal(args.workspace,workspace);
  assert.equal(args.run,run);
  assert.equal(args.maxTurns,2);
  assert.match(args.ticket,/^[a-f0-9]{64}$/u);
  assert.equal(jobs.length,0);
});
