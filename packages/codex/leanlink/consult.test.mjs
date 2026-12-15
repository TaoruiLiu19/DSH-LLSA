import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Archive } from './store.mjs';
import { consult } from './consult.mjs';
import { consultationArgs, findTool, invoke } from './tools.mjs';

const scope = { workspace: 'local', run: 'case' };
const text = 'Exact header\r\nＡ\n00199 🍋\r\nＢ\napproved=false';
const branches = [
  { step: 'a', brief: 'Read A', from: 'Ａ', until: 'Ｂ', model: 'gpt-6.2-sol', effort: 'low' },
  { step: 'b', brief: 'Read B', from: 'Ｂ' },
];
const request = { ...scope, text, branches };
const usage = { input_tokens: 347, cached_input_tokens: 125, output_tokens: 15 };
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'll-consult-'));
  const connections = [];
  const open = () => {
    const archive = new Archive(dir, scope.workspace);
    connections.push(archive);
    return archive;
  };
  t.after(() => {
    connections.forEach(c => c.close());
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const a = open();
  const calls = [];
  const review = async r => {
    calls.push(r);
    return { text: r.step + ' correct', usage, threadId: r.step, turnId: r.step + '-turn' };
  };
  const run = (args = request, conn = a, options = {}) => consult(conn, consultationArgs(args), { review, ...options });
  return { a, open, review, calls, run };
}

test('branch isolation, single reservation and atomic manual acceptance across connections', async t => {
  const { a, open, calls, run } = setup(t);
  const b = open();
  const [r, concurrent] = await Promise.all([run(), run(request, b)]);
  assert.equal(concurrent.status, 'unconfirmed');
  assert.equal(concurrent.replayed, true);
  assert.equal(r.status, 'ready');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].brief, 'Read A\n\nSource material\nＡ\n00199 🍋\r\n');
  assert.equal(calls[1].brief, 'Read B\n\nSource material\nＢ\napproved=false');
  assert.equal(calls[1].effort, 'medium');
  assert.equal(calls[0].effort, 'low');
  assert.equal(r.throughSeq, 3);
  assert.deepEqual(r.results[0].usage, { input: 347, cached: 125, output: 15 });
  assert.equal(a.read({ ...scope, ref:r.inputRef, start:0, bytes:512 }).text, text);
  assert.deepEqual(b.lookup(scope).coverage.pending, ['a','b']);
  const record = invoke(b, findTool('leanlink_review_results'), { ...scope, inputVersion:1, expectedSeq:r.throughSeq, opId:'verified',
    results:r.results.map(({step,ref})=>({step,ref,decision:'accepted',reason:'independently checked'})) });
  assert.equal(record.coverage.complete,true);
  const replay = await run(request, open());
  assert.equal(replay.replayed,true);
  assert.equal(replay.currentSeq,5);
  assert.deepEqual(replay.results,r.results);
  for (const changed of [{text:text+'!'}, {branches:[branches[1],branches[0]]},
    {branches:[{...branches[0],effort:'high'},branches[1]]}]) {
    await assert.rejects(run({...request,...changed}), {code:'CONSULT_CONFLICT'});
  }
  assert.equal(calls.length,2);
});

test('rejects ambiguous slices, duplicate steps, missing plans and excess bytes before spending', async t => {
  const { a, calls, run } = setup(t);
  const b = branches[0];
  for (const first of [{...b,from:'missing'}, {...b,until:'missing'}, {...b,until:'header'}, {...b,from:'0'},
    {...b,step:'b'}, {...b,brief:'🍋'.repeat(8200)}, {...b,brief:'\u200b'}]) {
    await assert.rejects(run({...request,branches:[first,branches[1]]}),{code:'INVALID_ARGUMENT'});
  }
  await assert.rejects(run({...request,workspace:'other'}),{code:'SCOPE_MISMATCH'});
  await assert.rejects(run({...request,inputVersion:1}),{code:'INVALID_ARGUMENT'});
  assert.equal(a.run(scope.workspace,scope.run),undefined);
  a.submit({...scope,opId:'old',expectedVersion:0,text});
  await assert.rejects(run(),{code:'VERSION_CONFLICT'});
  await assert.rejects(run({...scope,inputVersion:1,branches}),{code:'INVALID_TARGET'});
  assert.equal(calls.length,0);
});

test('one failed or unmetered branch is never promoted or automatically retried', async t => {
  const { a, open, calls, run, review } = setup(t);
  const tryOne = async r => {
    const result=await review(r);
    if(r.step==='b') throw Object.assign(new Error('sensitive text'),{started:true,usage});
    return {...result,text:'🍏'.repeat(1300)};
  };
  const r=await run(request,a,{review:tryOne});
  assert.equal(r.status,'partial');
  assert.equal(r.results[0].truncated,true);
  assert.equal(Array.from(r.results[0].text).length,1200);
  assert.equal(a.read({...scope,ref:r.results[0].ref,start:0,bytes:8000}).text,'🍏'.repeat(1300));
  assert.equal(r.results[1].usage.output,15);
  assert.ok(!JSON.stringify(r).includes('sensitive'));
  assert.equal((await run(request,open())).replayed,true);
  assert.equal(calls.length,2);
  const failed=await run({...request,run:'unknown'},a,{review:async()=>({text:'answer'})});
  assert.equal(failed.status,'failed');
  assert.equal(failed.results[0].usage,null);
  assert.equal(a.lookup({...scope,run:'unknown'}).entries.length,1);
});

test('existing input consult will not overwrite results revised while checks are running', async t => {
  const { a, open, run, calls }=setup(t);
  const b=open();
  const submit={...scope,text,expectedVersion:0,opId:'start',steps:['a','b']};
  a.submit(submit);
  const old={...scope,inputVersion:1,branches};
  const pending=run(old);
  b.submit({...submit,text:text+' 2',opId:'revision',expectedVersion:1});
  const r=await pending;
  assert.equal(r.status,'stale');
  assert.equal(a.lookup(scope).entries.length,2);
  assert.equal((await run(old,b)).currentVersion,2);
  assert.equal(calls.length,1);
  assert.equal(r.results[1].started,false);
  const fresh=await run({...old,inputVersion:2});
  assert.equal(fresh.status,'ready');
  assert.equal(calls.length,3);
  assert.ok(calls[2].brief.endsWith(' 2'));
});

test('reserved work remains unconfirmed across abrupt abort without another charged attempt', async t => {
  const { a, open, run, calls }=setup(t);
  const r=await run(request,a,{signal:AbortSignal.abort()});
  assert.equal(r.status,'failed');
  assert.ok(r.results.every(row=>row.started===false));
  a.db.exec('UPDATE consult_runs SET receipt=NULL');
  assert.equal((await run(request,open())).status,'unconfirmed');
  assert.equal(calls.length,0);
});

test('a turn ID, acceptance or usage overrides conflicting setup flags',async t=>{
  for(const evidence of [{accepted:true},{turnId:'paid-turn'},{usage}]){
    const {run,a}=setup(t);
    let attempts=0;
    const r=await run(request,a,{parallel:false,stopOnIncomplete:true,review:async()=>{
      attempts++;
      throw Object.assign(new Error('private'),{started:false,setupRetryable:true,...evidence});
    }});
    assert.equal(attempts,1);
    assert.equal(r.newTurns,1);
    assert.equal(r.results[0].started,true);
    assert.equal((await run()).newTurns,0);
  }
});

test('edits during startup block the second setup attempt and the next reader',async t=>{
  const {run,a}=setup(t);
  let attempts=0;
  const result=await run(request,a,{parallel:false,review:async()=>{
    attempts++;
    a.submit({...scope,expectedVersion:1,text:'changed',opId:'edit'});
    throw Object.assign(new Error(),{started:false,setupRetryable:true});
  }});
  assert.equal(attempts,1);
  assert.equal(result.status,'stale');
  assert.equal(result.newTurns,0);
});

test('one retry for confirmed setup failure, never for submitted or unmetered turns', async t => {
  const { a, run, review } = setup(t);
  const calls = [];
  const r = await run(request, a, {review: async req => {
    calls.push(req.step);
    if (calls.length===1) throw Object.assign(new Error(),{started:false,setupRetryable:true});
    if (req.step==='b') throw Object.assign(new Error(),{started:true,setupRetryable:true});
    return review(req);
  }});
  assert.deepEqual(calls,['a','a','b']);
  assert.equal(r.results[0].setupAttempts,2);
  assert.equal(r.results[1].usage,null);
  assert.equal(r.status,'partial');
});
