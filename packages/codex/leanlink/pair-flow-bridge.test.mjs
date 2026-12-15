import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPairFlow} from './flow.mjs';

const python=process.platform==='win32'?'python':'python3';
function bridge(t,program,home){
  const temp=home?{path:home}:mkdtempDisposableSync(join(tmpdir(),'ll-bridge-'));
  if(!home)t.after(()=>temp.remove());
  const result=spawnSync(python,['-B','-c',program,process.execPath,temp.path],{
    cwd:import.meta.dirname,encoding:'utf8',windowsHide:true,timeout:15000,
    env:{...process.env,PYTHONUTF8:'1',CODEX_LEANLINK_HOME:temp.path,CODEX_LEANLINK_WORKSPACE:'bridge'},
  });
  if(result.error?.code==='ENOENT')return t.skip('Python is unavailable');
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
}

test('embedded review binds approval to the original task, plan and cap',t=>bridge(t,String.raw`
import sys, unittest
from unittest.mock import Mock, AsyncMock
from pair_flow import SyncPairFlow, PairFlow

check=unittest.TestCase()
def ready(coro):
    # All operations in this fixture are immediate mocks, never model requests.
    try: coro.send(None)
    except StopIteration as done: return done.value
    raise AssertionError('unexpected suspension')

for flow_type, mock in [(SyncPairFlow,Mock),(PairFlow,AsyncMock)]:
    with_async=flow_type is PairFlow
    flow=flow_type('bridge',home=sys.argv[2],node=sys.argv[1])
    task=dict(summary='sum',left='a',right='b')
    plan=dict(status='preview',plannedTurns=2,reuseRefs=['a',None])
    flow.preview=mock(return_value=plan)
    flow.run=mock(return_value=dict(deliverable=True,final='verified'))
    def invoke(**opts):
        result=flow.review(task,**opts)
        return ready(result) if with_async else result
    for approval in (None,mock(return_value=False),mock(return_value=1)):
        with check.assertRaises(PermissionError):invoke(approve=approval)
    with check.assertRaises(RuntimeError):invoke(approve=mock(return_value=True),max_turns=1)
    flow.run.assert_not_called()
    def authorize(t,p):
        t['left']='changed'
        p['reuseRefs'][0]='changed'
        p['plannedTurns']=3
        return True
    assert invoke(approve=mock(side_effect=authorize))=='verified'
    flow.run.assert_called_once_with(dict(summary='sum',left='a',right='b'),
        expected=dict(status='preview',plannedTurns=2,reuseRefs=['a',None]),max_turns=2)
    plan['plannedTurns']=0
    approval=mock(side_effect=AssertionError('replay asked for budget'))
    assert invoke(approve=approval,max_turns=0)=='verified'
    approval.assert_not_called()
    flow.run.return_value=dict(deliverable=False,status='incomplete',run='interrupted',final='unverified')
    with check.assertRaisesRegex(RuntimeError,'No approved result'):invoke(max_turns=0)
    assert flow.run.call_count==3
`));

test('SyncPairFlow uses one real Node channel without asyncio or paid turns',t=>bridge(t,String.raw`
import inspect,sys,unittest
from pair_flow import SyncPairFlow, PairFlow, _approved
with unittest.TestCase().assertRaisesRegex(RuntimeError, 'serverOverloaded.*preview_resume'):
    _approved(dict(status='incomplete',run='trial',calls=[dict(providerCode='serverOverloaded')]))
for method in ('preview','estimate','run','review','preview_resume','resume','dispatch','close'):
    sync,asynchronous=getattr(SyncPairFlow,method),getattr(PairFlow,method)
    assert inspect.signature(sync)==inspect.signature(asynchronous)
    assert not inspect.iscoroutinefunction(sync) and inspect.iscoroutinefunction(asynchronous)
check=unittest.TestCase()
task=dict(summary='比较两份结果',left='1',right='2',structured=True)
calls=[]
def native():
    calls.append('native')
    return 'host'

class LocalFlow(SyncPairFlow):
    def _send(self,message):
        assert message['action']!='run' or message['maxTurns']==0, 'test must never authorize paid work'
        return super()._send(message)

with LocalFlow('bridge',home=sys.argv[2],node=sys.argv[1],patient=True,local_wal=True) as flow:
    assert flow.dispatch(task,native=native,max_turns=0)=='host'
    with check.assertRaisesRegex(RuntimeError,'TURN_LIMIT'):
        flow.dispatch(task,native=native,auto_cost=True,max_turns=0)
    with check.assertRaises(ValueError): flow.run(task,max_turns=False)
    with check.assertRaises(TypeError): flow.estimate(task,require_pair=1)
    assert flow._worker is None
    preview=flow.preview(task)
    worker=flow._worker
    assert preview['newTurns']==0 and preview['plannedTurns']==3
    blocked=flow.estimate(task,max_turns=0,require_pair=True)
    assert blocked['cost']['route']=='blocked' and blocked['newTurns']==0
    with check.assertRaisesRegex(RuntimeError,'TURN_LIMIT'):
        flow.run(task,max_turns=0,expected=preview)
    with check.assertRaisesRegex(RuntimeError,'TURN_LIMIT'):
        flow.dispatch(task,native=native,max_turns=0,auto_cost=True,require_pair=True)
    assert flow.dispatch(task,native=native,max_turns=1,auto_cost=True,recurring=True)=='host'
    assert calls==['native','native']
    assert flow.preview(task)==preview and flow._worker is worker
assert worker.poll()==0 and worker.stdin.closed and worker.stdout.closed
flow.close()
with check.assertRaisesRegex(RuntimeError,'Closed'): flow.preview(task)
with check.assertRaisesRegex(RuntimeError,'Closed'): flow.dispatch(task,native=native,max_turns=1)
`));

test('Python reads a genuine interrupted archive, then replays an offline recovery with a zero budget',async t=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-py-recover-'));
  t.after(()=>temp.remove());
  const task={summary:'compare',left:'1',right:'2',parallel:false};
  let calls=0;
  const flow=createPairFlow({workspace:'bridge',home:temp.path,review:async({step})=>{
    const id=++calls;
    if(id===2)throw Object.assign(new Error('fixture'),{stage:'inference',reason:'runtime',started:true,accepted:true});
    const ok={quote:'',reason:'checked',decision:'accepted'};
    return {text:step?'ok':JSON.stringify({results:{L:ok,R:ok},final:'verified fixture'}),
      threadId:'thread'+id,turnId:'turn'+id,usage:{input_tokens:30,cached_input_tokens:3,output_tokens:5}};
  }});
  const setup=String.raw`
import sys,unittest
from pair_flow import SyncPairFlow
class NoSpend(SyncPairFlow):
    def _send(self,msg):
        assert msg['action']=='previewResume' or (msg['action']=='resume' and msg['maxTurns']==0)
        return super()._send(msg)
check=unittest.TestCase()
import os
os.environ["CODEX_LEANLINK_RETRY_GRACE"]="1"
with NoSpend('bridge',home=sys.argv[2],node=sys.argv[1],patient=True) as patient:
    assert patient._timeout(dict(action='resume',maxTurns=2))==570
os.environ.pop("CODEX_LEANLINK_RETRY_GRACE")
with NoSpend('bridge',home=sys.argv[2],node=sys.argv[1],patient=True) as patient:
    assert patient._timeout(dict(action='resume',maxTurns=2))==450
task=dict(summary='compare',left='1',right='2',parallel=False)
with NoSpend('bridge',home=sys.argv[2],node=sys.argv[1]) as flow:
    p=flow.preview_resume(task)
    assert p['previousUsageUnknown'] and p['previousKnownUsage']['input']==30
    assert flow._timeout(dict(action='resume',maxTurns=2))==250
`;
  try{
    const first=await flow.run(task,{maxTurns:3});
    assert.equal(first.deliverable,false);
    bridge(t,setup+String.raw`
    assert p['plannedTurns']==2 and p['missing']=='R'
    with check.assertRaises(ValueError): flow.resume(task,expected=p,max_turns=1)
    with check.assertRaises(ValueError): flow.resume(task,expected=p,max_turns=True)
    with check.assertRaises(ValueError): flow.resume(task,expected={**p,'ticket':'x'},max_turns=2)
    with check.assertRaisesRegex(RuntimeError,'PLAN_CHANGED'): flow.preview_resume({**task,'left':'changed'})
`,temp.path);
    const expected=flow.previewResume(task);
    assert.equal((await flow.resume(task,{maxTurns:2,expected})).deliverable,true);
  }finally{flow.close();}
  bridge(t,setup+String.raw`
    assert p['plannedTurns']==0
    result=flow.resume(task,expected=p,max_turns=0)
    assert result['deliverable'] and result['replayed'] and result['newTurns']==0
    assert result['final']=='verified fixture'
`,temp.path);
  assert.equal(calls,4);
});

test('broken and stalled pipes retire the channel, reap the worker and never retry',t=>bridge(t,String.raw`
import subprocess,sys,threading,time,unittest
from unittest.mock import patch
from pair_flow import SyncPairFlow
check=unittest.TestCase()

class Stub(SyncPairFlow):
    def _spawn(self):
        self.child=subprocess.Popen([sys.executable,'-B','-c',self.program],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE)
        return self.child

def stalled():
    flow=Stub('bridge')
    flow.program='import time; time.sleep(20)'
    return flow

for task in ({},{'left':'x'*2000000}):
    flow=stalled()
    flow._timeout=lambda message: 0.2
    with check.assertRaises(TimeoutError): flow.preview(task)
    assert flow.child.poll() is not None and flow.child.stdout.closed
    with check.assertRaisesRegex(RuntimeError,'Closed'): flow.preview(task)
    flow.close()

flow=stalled()
with patch('pair_flow.wait',side_effect=KeyboardInterrupt), check.assertRaises(KeyboardInterrupt):
    flow.preview({})
assert flow.child.poll() is not None
with check.assertRaisesRegex(RuntimeError,'Closed'): flow.preview({})

for expression in ('"{}"',r'"[]\n"',r'"x"*1048577+"\n"'):
    flow=Stub('bridge')
    flow.program='import sys; sys.stdin.readline(); sys.stdout.write('+expression+')'
    with check.assertRaises(RuntimeError): flow.preview({})
    assert flow.child.poll() is not None
    with check.assertRaisesRegex(RuntimeError,'Closed'): flow.preview({})

flow=stalled()
errors=[]
def pending():
    try: flow.preview({})
    except RuntimeError as e: errors.append(str(e))
thread=threading.Thread(target=pending,daemon=True)
thread.start()
for _ in range(200):
    if flow._worker: break
    time.sleep(.01)
assert flow._worker
flow.close()
thread.join(timeout=2)
assert not thread.is_alive() and errors and flow.child.poll() is not None

flow=Stub('bridge')
flow.program='import sys,time; sys.stdin.readline(); print("{}",flush=True); time.sleep(20)'
assert flow.preview({})=={}
flow.close()
assert flow.child.poll() is not None and flow.child.stdout.closed
`));

test('PairFlow serializes real async requests and cancels blocked I/O on a working event loop',t=>{
  if(process.platform==='win32'){
    // Check the host before importing the bridge. Some restricted Windows
    // hosts cannot create asyncio's own loopback socket pair.
    const probe=spawnSync(python,['-B','-c','import asyncio; asyncio.run(asyncio.sleep(0))'],
      {timeout:2500,windowsHide:true,encoding:'utf8'});
    if(probe.error?.code==='ETIMEDOUT')return t.skip('Windows asyncio bootstrap timed out before bridge import');
  }
  bridge(t,String.raw`
import asyncio,subprocess,sys,unittest
from pair_flow import PairFlow
check=unittest.TestCase()
async def check_async():
    task=dict(summary='compare',left='1',right='2')
    async with PairFlow('bridge',home=sys.argv[2],node=sys.argv[1]) as flow:
        preview,estimate=await asyncio.gather(flow.preview(task),flow.estimate(task,max_turns=0))
        assert preview['newTurns']==estimate['newTurns']==0 and 'cost' in estimate
        with check.assertRaisesRegex(RuntimeError,'PLAN_CHANGED'): await flow.preview_resume(task)
        with check.assertRaises(ValueError): await flow.resume(task,expected=preview,max_turns=0)
        worker=flow._worker
    assert worker.poll()==0
    async with PairFlow('bridge') as flow:
        child=subprocess.Popen([sys.executable,'-B','-c','import time; time.sleep(20)'],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE)
        flow._spawn=lambda:child
        pending=asyncio.create_task(flow.preview(task))
        while flow._worker is None: await asyncio.sleep(.01)
        pending.cancel()
        with check.assertRaises(asyncio.CancelledError): await pending
        assert child.poll() is not None
        with check.assertRaisesRegex(RuntimeError,'Closed'): await flow.preview(task)
asyncio.run(check_async())
`);
});
