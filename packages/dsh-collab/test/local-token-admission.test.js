import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationManager } from '../src/manager.js';
import { CollaborationStore } from '../src/store.js';
import { LocalWorkspace } from '../src/local-workspace.js';

const budget = { code:'TOKEN_BUDGET' };

test('pre-step includes late bound deliveries once, leaving user, unrelated and altered messages in place',async t=>{
  const {manager}=fixture(t);
  const workspace=new LocalWorkspace({manager});
  const job={sessionId:'root',runId:'local-test',status:'running',controller:new AbortController()};
  workspace.byRun.set(job.runId,job);
  const nextStep=[{id:'question',source:{kind:'user'}}];
  const agent={id:'root',inbox:{nextStep,remove(id){
    const i=nextStep.findIndex(row=>row.id===id);
    if(i===-1)return false;
    nextStep.splice(i,1);return true;
  }}};
  const relay=id=>({id:'dsh-collab:'+id,role:'user',source:{kind:'dsh-collab',form:'relay',runId:job.runId,
    senderId:'child',logicalMessageId:id},content:[{type:'text',text:id}]});
  const altered=relay('altered'),foreign=relay('foreign');
  altered.content[0].text='changed';
  foreign.source.runId='other';
  nextStep.push(altered,foreign);
  t.mock.method(manager.store,'getMessage',id=>({runId:job.runId,sender:'child',recipient:'root',projection:{text:id}}));
  t.mock.method(manager.store,'getWorkItems',()=>[{childId:'child',state:'submitted'}]);
  const gate=Promise.withResolvers();
  manager.settlements.set('child',gate.promise.finally(()=>manager.settlements.delete('child')));
  const decision={kind:'enter',messages:[{id:'one'}]};
  const first=workspace.admitReplies(agent,decision);
  nextStep.push(relay('answer'));gate.resolve();
  const admitted=await first;
  assert.deepEqual(admitted.messages.map(m=>m.id),['one','dsh-collab:answer']);
  assert.deepEqual(nextStep.map(m=>m.id),['question','dsh-collab:altered','dsh-collab:foreign']);
  assert.equal(await workspace.admitReplies(agent,admitted),admitted);
  nextStep.push(relay('late'));
  const rejected={kind:'reject'};
  assert.equal(await workspace.admitReplies(agent,rejected),rejected);
  await assert.rejects(workspace.admitReplies(agent,decision,AbortSignal.abort()),{name:'AbortError'});
  assert.equal(nextStep.at(-1).id,'dsh-collab:late');
});

test('only the active local owner may end on a successful final after reviewing every child',t=>{
  const {manager}=fixture(t);
  const workspace=new LocalWorkspace({manager});
  assert.equal(workspace.readyToFinish('root'),false);
  const job={sessionId:'root',runId:'local-test',status:'running',controller:new AbortController()};
  workspace.byRun.set(job.runId,job);
  manager.bindings.set('child',{parentId:'root',runId:job.runId});
  assert.equal(workspace.readyToFinish('child'),false);
  assert.equal(workspace.readyToFinish('root'),true);
  const rows=[];
  t.mock.method(manager.store,'getWorkItems',()=>rows);
  rows.push({state:'succeeded',verificationEventId:'first'}, {state:'submitted'});
  for(const state of ['submitted','ready','running','failed','unknown','cancelled','succeeded']){
    rows[1].state=state;
    assert.throws(()=>workspace.readyToFinish('root'),{code:'REVIEW_CHILD_RESULTS_FIRST'});
  }
  rows[1].verificationEventId='second';
  assert.equal(workspace.readyToFinish('root'),true);
  job.controller.abort();
  assert.throws(()=>workspace.readyToFinish('root'),{code:'USER_INTERRUPTED'});
  job.status='completed';
  assert.throws(()=>workspace.readyToFinish('root'),{code:'WORKSPACE_CLOSED'});
});

for (const [setting, effective] of [[undefined,100000],[0,100000],[60000,60000],[95000,95000],[200000,100000]]) {
  test('new workspace task: local setting '+setting+' resolves to '+effective, async t=>{
    const {manager}=fixture(t);
    const ctx={agents:{create:async()=>({agent:{followup(){},whenIdle:async()=>{},
      session:{deriveMessages:()=>[{role:'assistant',content:[{type:'text',text:'ok'}]}]}},dispose:async()=>{}})}};
    const workspace=new LocalWorkspace({manager,ctx,maxRunTokens:setting});
    const input={requestId:'test-local-budget',prompt:'check two lists'};
    const job=await workspace.startTask(input);
    await workspace.jobs.get(job.id).promise;
    assert.equal(workspace.getTask(job.id).status,'completed');
    assert.equal(workspace.status().limits.maxRunTokens,effective);
    assert.equal(manager.runLimits.get(job.runId).maxRunTokens,effective);
    assert.equal((await workspace.startTask(input)).id,job.id);
    assert.ok(manager.reserveCall(job.sessionId,'fits',effective));
    assert.throws(()=>manager.reserveCall(job.sessionId,'over',1),budget);
    await workspace.close();
  });
}

test('invalid host values fail explicitly, task body has no budget override',async t=>{
  const {manager}=fixture(t);
  for(const maxRunTokens of [-1,0.5,Infinity,NaN,'0',null]) {
    assert.throws(()=>new LocalWorkspace({manager,maxRunTokens}),{code:'INVALID_RUN_BUDGET'});
  }
  const workspace=new LocalWorkspace({manager,maxRunTokens:60000});
  await assert.rejects(workspace.startTask({requestId:'test-local-budget',prompt:'x',maxRunTokens:0}),{code:'INVALID_INPUT'});
  await workspace.close();
});

function fixture(t) {
  const scratch = mkdtempDisposableSync(join(tmpdir(),'llsa-admission-'));
  let manager, store;
  function open() {
    store = new CollaborationStore({stateDir:scratch.path});
    manager = new CollaborationManager({store,maxRunTokens:100000, maxOutputTokens:8192});
  }
  async function close(){await manager.close();store.close();}
  open();
  manager.bindRoot('root',{runId:'local-test'});
  manager.setRunLimits('local-test',{maxRunTokens:60000,maxOutputTokens:4096});
  t.after(async()=>{ await close(); scratch.remove(); });
  return { get manager(){return manager;}, get store(){return store;}, async restart(){await close();open();} };
}

test('explicitly limited local root caps concurrent reservations without policing unrelated chat', t=>{
  const {manager}=fixture(t);
  manager.bindRoot('ordinary');
  assert.ok(manager.reserveCall('ordinary','ordinary1',120000));
  assert.throws(()=>manager.reserveCall('root','too-large',60001),budget);
  manager.pause('local-test',false);
  manager.reserveCall('root','one',35000);
  manager.reserveCall('root','two',25000);
  assert.throws(()=>manager.reserveCall('root','three',1),budget);
});

test('pending local call and partial usage survive restart and count exactly once',async t=>{
  const f=fixture(t);
  f.manager.reserveCall('root','missing',45000);
  f.store.recordRequest({callId:'missing',runId:'local-test',estimate:45000});
  f.store.recordUsage({callId:'missing',runId:'local-test',inputTokens:11000,outputTokens:null});
  f.manager.releaseCall('missing');
  await f.restart();
  assert.ok(f.manager.reserveCall('root','fits',15000));
  assert.throws(()=>f.manager.reserveCall('root','over',1),budget);
});

test('child reservation counts toward the next local root request',async t=>{
  const {manager}=fixture(t);
  manager.backend={start:async()=>({result:Promise.resolve({stopReason:'aborted',output:[]}),dispose:async()=>{}})};
  manager.allowPaidManagedChildren=true;
  const child=await manager.delegate({id:'root'},{objective:'verify section'});
  assert.ok(manager.reserveCall(child.childId,'nested',21000));
  assert.throws(()=>manager.reserveCall('root','over',39001),budget);
});
