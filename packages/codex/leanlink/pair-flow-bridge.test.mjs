import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const python=process.platform==='win32'?'python':'python3';
function bridge(t,program){
  const temp=mkdtempDisposableSync(join(tmpdir(),'ll-bridge-'));
  t.after(()=>temp.remove());
  const result=spawnSync(python,['-B','-c',program,process.execPath,temp.path],{
    cwd:import.meta.dirname,encoding:'utf8',windowsHide:true,timeout:15000,
    env:{...process.env,PYTHONUTF8:'1',CODEX_LEANLINK_HOME:temp.path,CODEX_LEANLINK_WORKSPACE:'bridge'},
  });
  if(result.error?.code==='ENOENT')return t.skip('Python is unavailable');
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
}

test('SyncPairFlow uses one real Node channel without asyncio or paid turns',t=>bridge(t,String.raw`
import inspect,sys,unittest
from pair_flow import SyncPairFlow, PairFlow
for method in ('preview','estimate','run','dispatch','close'):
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
