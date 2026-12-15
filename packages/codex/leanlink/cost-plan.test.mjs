import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {Archive} from './store.mjs';
import {createPairFlow} from './flow.mjs';
import {quickReview} from './quick.mjs';
import {costPlan} from './cost-plan.mjs';

const task={summary:'Compare totals',left:'supply 15',right:'demand 20'};
const large={summary:'Balance',left:'sales 12\n'.repeat(400),right:'refunds 3\n'.repeat(400),incremental:true};
const workspace='cost';
const settings={autoCost:true,recurring:true,maxTurns:3};

function setup(t){
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-estimate-'));
  const home=temp.path,active={calls:[],nativeCalls:0};
  const native=async()=>{active.nativeCalls++;return 'one';};
  const review=async({step})=>{
    const id=active.calls.push(step??'main');
    if(active.fail)throw new Error('injected');
    const checked={decision:'accepted',quote:'',reason:'checked'};
    const text=step?'private-answer-'+step:JSON.stringify({results:{L:checked,R:checked},final:'paired'});
    const input=step?1800:3550;
    return {text,threadId:'t'+id,turnId:'c'+id,
      usage:{input_tokens:input,cached_input_tokens:200,output_tokens:step?95:304}};
  };
  const flow=createPairFlow({workspace,home,review});
  t.after(()=>{flow.close();temp.remove();});
  return Object.assign(active,{home,native,flow});
}

test('cost preview is local, scales with bytes and starts no reservation',t=>{
  const {flow,home,calls}=setup(t);
  const p=flow.estimate(task,settings),q=flow.estimate(large,settings);
  assert.equal(p.cost.route,'native');
  assert.equal(p.newTurns,0);
  assert.equal(p.cost.solo.calls,1);
  assert.equal(p.cost.managed.calls,3);
  assert.deepEqual(p.cost.samples,{reader:0,main:0,solo:0});
  for(const k of ['solo','managed'])assert(q.cost[k].tokens>p.cost[k].tokens);
  assert.equal(p.cost.managed.tokens,p.cost.managed.readerTokens+p.cost.managed.mainTokens);
  assert.deepEqual(calls,[]);
  const a=new Archive(home,workspace);
  try{assert.equal(a.db.prepare('SELECT count(*) AS n FROM runs').get().n,0);}
  finally{a.close();}
});

test('an uncalibrated v3 forecast charges each new reader and the changed wire size separately',t=>{
  const {flow,calls}=setup(t);
  const text=flow.estimate(task,settings).cost;
  const typed=flow.estimate({...task,structured:true},settings).cost;
  assert.equal(typed.managed.readerTokens-text.managed.readerTokens,2*(21+59));
  assert.equal(typed.managed.briefBytes-text.managed.briefBytes,2*141);
  assert.deepEqual(typed.solo,text.solo);
  const auto=flow.estimate({...task,structured:'auto'},settings);
  assert.equal(auto.format.selected,'text');
  assert.equal(auto.format.structured.tokens,typed.managed.tokens);
  assert.equal(calls.length,0);
});

test('auto prices both legs of structured communication before changing a calibrated plain workflow',async t=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'ll-cost-near-tie-'));
  const calls=[];
  const flow=createPairFlow({workspace,home:tmp.path,review:async({step})=>{
    const id=calls.push(step??'main');
    const ok={decision:'accepted',quote:'',reason:'checked'};
    const text=step?'y'.repeat(480):JSON.stringify({results:{L:ok,R:ok},final:'paired'});
    return {text,threadId:'thread-'+id,turnId:'turn-'+id,
      usage:{input_tokens:step?520:1000,output_tokens:step?160:380,cached_input_tokens:0}};
  }});
  t.after(()=>{flow.close();tmp.remove();});
  const initial={summary:'Check overall',left:'A',right:'B'};
  await flow.run(initial,{maxTurns:3});
  const next={...initial,left:'C',right:'D',structured:'auto'};
  const p=flow.estimate(next,{requirePair:true});
  assert.equal(p.format.text.calls,3);
  assert.equal(p.format.structured.calls,3);
  assert.equal(p.format.selected,'text');
  assert(p.format.text.tokens<p.format.structured.tokens);
  assert.equal(p.cost.samples.reader,2);
  assert.equal(p.cost.route,'archive');
  assert.equal(calls.length,3);
});

test('same-format receipts replace defaults and price actual escaped candidate bytes',async t=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'ll-cost-escaped-'));
  const calls=[];
  const payload={...task,left:'ABC',right:'BNEW',structured:true};
  const flow=createPairFlow({workspace,home:tmp.path,review:async({step,brief})=>{
    const id=calls.push({step,brief});
    const ok={decision:'accepted',quote:'',reason:'checked'};
    const text=step?JSON.stringify({answer:'"quoted"',check:'two\nlines',exceptions:['keep "P1"']}):
      JSON.stringify({results:{L:ok,R:ok},final:'paired'});
    return {text,threadId:'thread-'+id,turnId:'turn-'+id,
      usage:{input_tokens:700,cached_input_tokens:0,output_tokens:60}};
  }});
  t.after(()=>{flow.close();tmp.remove();});
  await flow.run(payload,{maxTurns:3});
  const edit={...payload,right:'BALT'};
  const plan=flow.estimate(edit,settings);
  assert.equal(plan.cost.samples.reader,2);
  assert.deepEqual(plan.reusedSteps,['L']);
  assert.equal(plan.cost.managed.readerTokens,760);
  assert.equal(calls.length,3);
  const actual=await flow.run(edit,{expected:plan,maxTurns:2});
  assert(actual.deliverable);
  assert.equal(plan.cost.managed.briefBytes,Buffer.byteLength(calls.at(-1).brief));
  assert.equal(flow.estimate(edit,settings).cost.managed.tokens,0);
});

test('the host opts in and only one path can be launched',async t=>{
  const f=setup(t);
  const opts={...settings,native:f.native};
  assert.equal(await f.flow.dispatch(task,opts),'one');
  assert.deepEqual(f.calls,[]);
  assert.equal(f.nativeCalls,1);
  // A user-controlled property in the task cannot turn on routing.
  assert.equal(await f.flow.dispatch({...task,autoCost:true},{...opts,autoCost:false}),'paired');
  assert.equal(f.nativeCalls,1);
  assert.deepEqual(f.calls,['L','R','main']);
});

test('independent review and archival requirements win over estimated cost and parallelism',async t=>{
  const f=setup(t);
  for(const key of ['requirePair','requireArchive']){
    const opts={...settings,[key]:true,native:f.native,verifiedCache:true,nativeParallel:true};
    const input={...task,shared:key};
    assert.equal(f.flow.estimate(input,opts).cost.code,'required');
    assert.equal(f.flow.estimate(input,{...opts,maxTurns:2}).cost.route,'blocked');
    await assert.rejects(f.flow.dispatch(input,{...opts,maxTurns:2}),{code:'TURN_LIMIT'});
    assert.equal(await f.flow.dispatch(input,opts),'paired');
  }
  assert.equal(f.nativeCalls,0);
  assert.equal(f.calls.length,6);
});

test('cost planning respects host bypass and a zero budget without touching storage',async t=>{
  const f=setup(t);
  for(const flags of [{fresh:true},{verifiedCache:true},{recurring:false}]){
    const options={...settings,...flags,native:f.native};
    assert.equal(await f.flow.dispatch(task,options),'one');
    await assert.rejects(f.flow.dispatch(task,{...options,maxTurns:0}),{code:'TURN_LIMIT'});
  }
  assert.equal(f.nativeCalls,3);
  assert.equal(existsSync(join(f.home,'archive')),false);
  assert.deepEqual(f.calls,[]);
});

test('the budget is explicit and never inferred from a plan or from task text',async t=>{
  const f=setup(t),opts={...settings,native:f.native};
  for(const override of [{maxTurns:undefined},{maxTurns:3.1},{maxTurns:-1},{maxTurns:true},
    {maxTurns:4},{autoCost:1},{requirePair:'yes'},{requirePair:true,fresh:true}]){
    await assert.rejects(f.flow.dispatch(task,{...opts,...override}),{code:'INVALID_ARGUMENT'});
  }
  await assert.rejects(f.flow.dispatch({...task,maxTurns:3},{...opts,maxTurns:0}),{code:'TURN_LIMIT'});
  assert.equal(f.nativeCalls+f.calls.length,0);
  assert.equal(await f.flow.dispatch(task,{...opts,maxTurns:1}),'one');
  assert.equal(f.nativeCalls,1);
  assert.deepEqual(f.calls,[]);
});

test('current usage and verified history calibrate per-role forecasts without returning source text',async t=>{
  const f=setup(t),opts={...settings,native:f.native};
  await f.flow.run(large,{maxTurns:3});
  const changed={...large,summary:'Compare totals again'};
  const p=f.flow.estimate(changed,opts);
  assert.deepEqual(p.cost.samples,{reader:2,main:1,solo:0});
  assert.deepEqual(p.reusedSteps,['L','R']);
  assert.equal(p.cost.managed.calls,1);
  assert.equal(p.cost.managed.readerTokens,0);
  assert.equal(p.cost.route,'archive');
  assert(p.cost.managed.tokens<p.cost.solo.tokens);
  assert(!JSON.stringify(p).includes('private-answer-'));
  assert(!JSON.stringify(p).includes('sales'));
  // Requiring full source leaves the call count unchanged, but not the cost.
  const pin=f.flow.estimate({...changed,requireSource:'L'},opts);
  assert.equal(pin.cost.managed.calls,1);
  assert(pin.cost.managed.mainTokens>p.cost.managed.mainTokens);
  assert.equal(await f.flow.dispatch(changed,opts),'paired');
  assert.deepEqual(f.calls,['L','R','main','main']);
  const singleHit=f.flow.estimate({...changed,right:'new'},opts);
  assert.equal(singleHit.cost.managed.calls,2);
  assert(singleHit.cost.managed.readerTokens>0);
  const replay=f.flow.estimate(changed,{...opts,maxTurns:0});
  assert.equal(replay.cost.code,'replay');
  assert.equal(replay.cost.managed.tokens,0);
  assert.equal(await f.flow.dispatch(changed,{...opts,maxTurns:0}),'paired');
  assert.equal(f.calls.length,4);
  assert.equal(f.nativeCalls,0);
});

test('workspace calibration ignores other workspaces and superseded inputs',async t=>{
  const f=setup(t),a=new Archive(f.home);
  const review=async()=>({text:JSON.stringify({results:{answer:{text:'ok',decision:'accepted',reason:'confirmed'}},final:'ok'}),
    threadId:'tid',turnId:'turn',usage:{input_tokens:2000,cached_input_tokens:0,output_tokens:900}});
  try{
    const original=f.flow.estimate(task,settings).cost.solo.tokens;
    await quickReview(a,{workspace:'elsewhere',text:'private'}, {review});
    assert.equal(f.flow.estimate(task,settings).cost.solo.tokens,original);
    const job=await quickReview(a,{workspace,text:'private'},{review});
    const used=f.flow.estimate(task,settings).cost;
    assert.equal(used.samples.solo,1);
    assert(used.solo.tokens>original);
    a.submit({workspace,run:job.run,expectedVersion:1,opId:'revise',text:'revised'});
    assert.equal(f.flow.estimate(task,settings).cost.solo.tokens,original);
  }finally{a.close();}
});

test('overlapping history validates each source once per estimate and discards it on withdrawal',async t=>{
  const f=setup(t);
  const input=i=>({...large,summary:'Revision '+i,structured:'auto'});
  let first;
  for(let i=1;i<=10;i++){
    const r=await f.flow.run(input(i),{maxTurns:i===1?3:1});
    assert(r.deliverable);
    if(i===1)first=r;
    else assert.equal(r.aggregation.mode,'incremental');
  }
  const a=new Archive(f.home,workspace);
  try{
    // Count real archive reads, independent of machine speed and statement reuse.
    const read=a.scopedRef.bind(a);
    let reads=0;
    a.scopedRef=(...args)=>{
      assert(a.db.isTransaction);
      reads++;
      return read(...args);
    };
    const next=input(11);
    const candidate={...next,workspace,structured:false,maxTurns:3,
      text:next.summary+'\n【L】\n'+next.left+'\n【R】\n'+next.right};
    const estimate=()=>costPlan(a,candidate,f.flow.preview(next),'archive',settings);
    const before=estimate();
    assert.equal(before.samples.main,10);
    assert.equal(before.managed.calls,1);
    assert.equal(reads,20);
    assert.equal(a.db.isTransaction,false);
    a.submit({workspace,run:first.run,expectedVersion:1,opId:'withdraw',text:'new evidence'});
    const after=estimate();
    assert.equal(after.samples.main,0);
    assert.equal(after.managed.calls,3);
    assert.equal(f.calls.length,12);
  }finally{a.close();}
});

test('a failed reservation is never converted into an automatic native retry',async t=>{
  const f=setup(t),opts={...settings,native:f.native};
  f.fail=true;
  await assert.rejects(f.flow.dispatch({...task,parallel:false},{...opts,requirePair:true}),{code:'NOT_APPROVED'});
  const p=f.flow.estimate(task,opts);
  assert.equal(p.cost.code,'replay');
  assert.deepEqual(p.cost.samples,{reader:0,main:0,solo:0});
  await assert.rejects(f.flow.dispatch(task,opts),{code:'NOT_APPROVED'});
  assert.equal(f.nativeCalls,0);
  assert.equal(f.calls.length,1);
});

test('estimated warm communication includes unique checks and retains structured exceptions',async t=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-cost-wire-'));
  const payload={...large,structured:true};
  const briefHistory=[];
  const review=async({step,brief})=>{
    const id=briefHistory.push(brief);
    const ok={decision:'accepted',quote:'',reason:'confirmed totals'};
    const text=step?JSON.stringify({answer:'net 9',check:'extra-evidence'.repeat(30),exceptions:['except P7']}):
      JSON.stringify({results:{L:ok,R:ok},final:'combined'});
    return {text,threadId:'test'+id,turnId:'turn'+id,
      usage:{input_tokens:1500,cached_input_tokens:0,output_tokens:250}};
  };
  const flow=createPairFlow({workspace,home:temp.path,review});
  t.after(()=>{flow.close();temp.remove();});
  const cold=flow.estimate(payload,settings);
  assert(cold.structured);
  assert(cold.cost.managed.readerTokens>flow.estimate(large,settings).cost.managed.readerTokens);
  await flow.run(payload,{expected:cold,maxTurns:3});
  const update={...payload,summary:'balance again'};
  const p=flow.estimate(update,settings);
  assert.equal(p.cost.samples.reader,2);
  assert.equal(p.cost.managed.calls,1);
  const r=await flow.run(update,{expected:p,maxTurns:1});
  assert(r.deliverable);
  assert.equal(p.cost.managed.briefBytes,Buffer.byteLength(briefHistory.at(-1)));
  assert(briefHistory.at(-1).includes('except P7')&&briefHistory.at(-1).includes('extra-evidence'));
  assert(!JSON.stringify(p).includes('except P7'));
  assert(!JSON.stringify(p).includes('extra-evidence'));
  const plain=flow.estimate(large,settings);
  assert.equal(plain.cost.managed.calls,3);
  assert.equal(plain.cost.samples.reader,0);
});

test('Python options and the real Node estimate protocol agree without model access',t=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-cost-python-'));
  t.after(()=>temp.remove());
  // Check the asynchronous API's protocol independently of host event loop
  // creation. The actual Python bridges are covered in pair-flow-bridge.test.mjs.
  const program=`
import json, subprocess, sys
from pair_flow import PairFlow
class OfflineFlow(PairFlow):
    async def _send(self, message):
        assert message['action']=='estimate', 'test must never start a model'
        raw = subprocess.run([sys.argv[1], '--no-warnings', 'flow.mjs', '--stdio', 'py'],
            input=json.dumps(message)+'\\n', capture_output=True, check=True, text=True, timeout=10)
        result=json.loads(raw.stdout)
        assert result['newTurns']==0
        return result
async def check():
    flow=OfflineFlow('py')
    args=dict(recurring=True,max_turns=1)
    task=dict(summary='compare',left='1',right='2',structured=True)
    v=await flow.estimate(task,**args)
    assert v['cost']['route']=='native' and v['structured']
    forced=await flow.estimate(task,max_turns=3,require_archive=True)
    assert forced['cost']['route']=='archive' and forced['cost']['managed']['calls']==3
    limit=await flow.estimate(task,require_archive=True,**args)
    assert limit['cost']['route']=='blocked'
    calls=[]
    async def native():
        calls.append(1)
        return 'host'
    assert await flow.dispatch(task,native=native,auto_cost=True,**args)=='host'
    for budget,policy in [(1,{'require_pair':True}),(1,{'require_archive':True}),(0,{})]:
        try:
            await flow.dispatch(task,native=native,auto_cost=True,recurring=True,
                max_turns=budget,**policy)
            raise AssertionError('budget')
        except RuntimeError as e:
            assert str(e)=='TURN_LIMIT'
    assert calls==[1]
try: check().send(None)
except StopIteration: pass
else: raise AssertionError('unexpected suspension')
`;
  const result=spawnSync(process.platform==='win32'?'python':'python3',['-B','-c',program,process.execPath],
    {cwd:import.meta.dirname,encoding:'utf8',windowsHide:true,timeout:35000,
      env:{...process.env,CODEX_LEANLINK_HOME:temp.path,CODEX_LEANLINK_WORKSPACE:'py'}});
  if(result.error?.code==='ENOENT')return t.skip('Python is unavailable');
  assert.equal(result.status,0,result.stderr??String(result.error));
});
