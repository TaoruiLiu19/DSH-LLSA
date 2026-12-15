import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtempSync,rmSync} from 'node:fs';
import {Archive} from '../leanlink/store.mjs';
import {quickReview,resumeQuick} from '../leanlink/quick.mjs';
import {interactive,formatReceipt} from './review.mjs';

const scope={workspace:'resume-fixture',run:'work-123'};
const fakeUsage={input_tokens:30,cached_input_tokens:12,output_tokens:8};
const answer=(id,text)=>({text,threadId:'thread-'+id,turnId:'turn-'+id,usage:fakeUsage});
const title='记账合计';

test('account setup failures offer a confirmed main-only recovery without an unknown charge',async t=>{
  const {home,go}=setup(t);
  const a=new Archive(home,scope.workspace);
  try{
    const failed=await quickReview(a,{...scope,pair:true,text:'sum\n【L】\nL=5\n【R】\nR=7'},{
      review:async({step})=>{
        if(step)return answer(step,step==='L'?'5':'7');
        throw Object.assign(new Error('sensitive provider text'),{reason:'runtime',stage:'account',
          accountIssue:'transport',started:false,accepted:false});
      }});
    const text=formatReceipt(failed);
    assert.match(text,/账号查询通信失败/);
    assert.match(text,/主审请求尚未提交/);
    assert.match(text,/菜单 7/);
    assert.doesNotMatch(text,/有用量无法确认|sensitive provider text/);
  }finally{a.close()}
  const p=await go('7\nr1\ncancel\n');
  assert.match(p.log,/仅重新汇总，新增最多 1 次/);
  assert.match(p.log,/原工单已核对输入 60（含缓存 24），输出 16 Token/);
  assert.doesNotMatch(p.log,/可能已计费/);
});

test('patient recovery still requires explicit confirmation and keeps the same turn limit',async t=>{
  const {home,go}=setup(t);
  const a=new Archive(home,scope.workspace);
  try{
    await quickReview(a,{...scope,pair:true,text:'sum\n【L】\n5\n【R】\n7'},{
      review:async({step})=>{
        if(step)return answer(step,step==='L'?'5':'7');
        throw Object.assign(new Error('timeout'),{stage:'stopped',reason:'deadline',started:true,accepted:true});
      }});
  }finally{a.close()}
  assert.match((await go(prompt+'patient\n')).log,/已取消/);
  let calls=0;
  const done=await go(prompt+'/confirm patient\n',{resumeQuick:(db,args,opts)=>{
    assert.equal(args.maxTurns,1);
    assert.equal(opts.patient,true);
    return resumeQuick(db,args,{...opts,review:async(req,options)=>{
      assert.equal(options.patient,true);
      calls++;
      const ok={decision:'accepted',quote:'',reason:'checked'};
      return answer('main',JSON.stringify({results:{L:ok,R:ok},final:'12'}));
    }});
  }});
  assert.equal(done.receipt.final,'12');
  assert.equal(calls,1);
});

test('a timed-out main review asks for one confirmation and retains both inputs',async t=>{
  const {home,go}=setup(t);
  const a=new Archive(home,scope.workspace);
  try {
    const r=await quickReview(a,{...scope,pair:true,text:'amount\n【L】\nL=5\n【R】\nR=7'},{
      review:async({step})=>{
        if(step)return answer(step,step==='L'?'5':'7');
        throw Object.assign(new Error('deadline'),{reason:'deadline',stage:'stopped',deadlineStage:'inference',started:true,accepted:true});
      }});
    assert.equal(r.status,'incomplete');
  }finally{a.close()}
  const previewed=await go(prompt+'cancel\n');
  assert.match(previewed.log,/仅重新汇总，新增最多 1 次/);
  assert.match(previewed.log,/可能已计费/);
  let n=0;
  const resume=(db,args)=>resumeQuick(db,args,{review:async({step})=>{
    assert.equal(step,undefined);
    n++;
    const ok={decision:'accepted',quote:'',reason:'checked'};
    return answer('main',JSON.stringify({results:{L:ok,R:ok},final:'12'}));
  }});
  const done=await go(prompt+'/confirm\n',{resumeQuick:resume});
  assert.equal(done.receipt.final,'12');
  assert.match(done.log,/沿用两份分审结果/);
  const replay=await go(prompt,{resumeQuick:resume});
  assert.equal(replay.receipt.newTurns,0);
  assert.equal(n,1);
});
const prompt='6\r\n'+scope.run+'\r\n';
function setup(t) {
  const home=mkdtempSync(join(tmpdir(),'ll-ui-recovery-'));
  const old={CODEX_LEANLINK_HOME:process.env.CODEX_LEANLINK_HOME,CODEX_LEANLINK_WORKSPACE:process.env.CODEX_LEANLINK_WORKSPACE};
  Object.assign(process.env,{CODEX_LEANLINK_HOME:home,CODEX_LEANLINK_WORKSPACE:scope.workspace});
  t.after(()=>{
    for (const [key,value] of Object.entries(old)) {
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
    rmSync(home,{recursive:true,force:true,maxRetries:3});
  });
  const go=async (s,options={})=>{
    const logs=[];
    const receipt=await interactive({input:Readable.from([s]),log:v=>logs.push(v),
      review:()=>assert.fail('unexpected ordinary review'),
      resumeQuick:()=>assert.fail('unexpected paid recovery'),...options});
    return {receipt,log:logs.join('\n')};
  };
  return {home,go};
}

test('menu 6 previews an interrupted Quick review, requires explicit confirmation and replays for zero turns',async t=>{
  const {home,go}=setup(t);
  const calls=[];
  const a=new Archive(home,scope.workspace);
  const text=title+'\n【left】\nsecret amount=2\n【right】\nsecret amount=3';
  const job={...scope,text,pair:true};
  try {
    const first=await quickReview(a,job,{review:async({step})=>{
      if(step==='left')return answer('original','2');
      throw Object.assign(new Error('no answer'),{started:true,stage:'stopped',reason:'deadline'});
    }});
    assert.equal(first.reason,'partial');
    const original=formatReceipt(first);
    assert.match(original,/菜单 6/);
    assert.match(original,/等待超时/);
    assert.match(original,/有用量无法确认/);
  } finally {a.close()}
  for (const input of ['', '/cancel\n','yes\n','/confirm x\n',' /confirm\n','/run\n/confirm\n']){
    const {log,receipt}=await go(prompt+input);
    assert.equal(receipt,undefined);
    for(const part of [title,scope.workspace,scope.run,'保留分支 left','原缺失分支 right','原工单部分用量无法确认','新增最多 2 次','/confirm'])assert.ok(log.includes(part),part);
    assert.doesNotMatch(log,/secret/);
  }
  const cap=[];
  const resume=async(archive,args,{signal})=>{
    cap.push(args.maxTurns);
    assert.equal(args.run,scope.run);
    assert.equal(args.workspace,scope.workspace);
    assert.match(args.ticket,/^[a-f0-9]{64}$/u);
    assert.equal(signal.aborted,false);
    return resumeQuick(archive,args,{signal,review:async({step})=>{
      calls.push(step??'main');
      if(step==='right')return answer('new','3');
      assert.equal(step,undefined);
      const ok={quote:'',decision:'accepted',reason:'checked against source'};
      return answer('aggregate',JSON.stringify({results:{left:ok,right:ok},final:'5'}));
    }});
  };
  const r=await go(prompt+'/confirm\n',{resumeQuick:resume});
  assert.equal(r.receipt.final,'5');
  assert.equal(r.receipt.coverage.complete,true);
  assert.equal(r.receipt.newTurns,2);
  assert.match(r.log,/补缺流程共 2 次模型调用/);
  assert.match(r.log,/原工单部分用量无法确认/);
  assert.match(r.log,/未命中输入 36，缓存输入 24，输出 16/);
  const replay=await go(prompt,{resumeQuick:resume});
  assert.equal(replay.receipt.final,'5');
  assert.equal(replay.receipt.newTurns,0);
  assert.equal(replay.receipt.replayed,true);
  assert.match(replay.log,/新增 0 次/);
  assert.match(replay.log,/本次没有调用模型/);
  assert.doesNotMatch(replay.log,/\/confirm/);
  assert.deepEqual(cap,[2,0]);
  assert.deepEqual(calls,['right','main']);
});

test('menu 6 never interprets invalid IDs, wrong-scope tickets or malformed turn caps as consent',async t=>{
  const {go}=setup(t);
  assert.equal((await go('6\n\n')).receipt,undefined);
  await assert.rejects(go('6\n../id\n/confirm\n'),{code:'INVALID_ARGUMENT'});
  await assert.rejects(go('6\nabsent\n/confirm\n'),{code:'RECOVERY_UNAVAILABLE'});
  const plan={status:'preview',...scope,ticket:'x',kept:'left',missing:'right',plannedTurns:2};
  for(const override of [{run:'other'},{workspace:'other'},{ticket:''},{plannedTurns:3},{plannedTurns:'0'},{status:'reviewed'}]){
    const previewResume=()=>({...plan,...override});
    await assert.rejects(go(prompt+'/confirm\n',{previewResume}),{code:'PLAN_CHANGED'});
  }
  const summary='\x1b[31m单据\u202e'+('金'.repeat(81))+'TAIL\r\nmore content';
  const {log}=await go(prompt,{previewResume:()=>({...plan,summary})});
  assert.match(log,/原工单摘要「单据金+…」/);
  assert.doesNotMatch(log,/\u202e|\x1b|TAIL|more content/);
});

test('receipt hints distinguish legacy stops, cancellation, deadlines, runtime failures and work that cannot be retried',()=>{
  const base={...scope,status:'incomplete',reason:'partial'};
  const branch=(reason)=>formatReceipt({...base,results:[{step:'b',stage:'stopped',reason}]});
  assert.match(branch(undefined),/取消或超时/);
  for(const [reason,hint] of [['deadline',/等待超时/],['cancelled',/复核已取消/],['runtime',/运行中断/]]){
    assert.match(branch(reason),hint);
    assert.match(formatReceipt({...base,reason,calls:[{error:'failed',usage:null}]}),hint);
  }
  const lost=formatReceipt({...scope,status:'unconfirmed',replayed:true});
  assert.match(lost,/无法确认/);
  assert.match(lost,/不会自动重试付费请求/);
  assert.doesNotMatch(lost,/菜单 6/);
  assert.doesNotMatch(formatReceipt({...base,recovery:{kept:'a'}}),/菜单 6/);
  assert.doesNotMatch(formatReceipt({...base,historical:true}),/菜单 6/);
});
