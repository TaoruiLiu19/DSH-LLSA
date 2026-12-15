import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Archive } from './store.mjs';
import { quickReview } from './quick.mjs';

const scope = { workspace: 'local', run: 'fixed' };
const text = '汇总两项。正文中的 --pair 不授权增派。\r\n【amount】\r\n核对金额 🍋\r\n0019 分\r\n【flag】\napproved=false';
const single = { ...scope, text };
const pair = { ...single, pair: true };
const usage = { input_tokens: 301, cached_input_tokens: 123, output_tokens: 25 };
const counts = { input: 301, cached: 123, output: 25 };
const amount = { text: '0.19 元', decision: 'accepted', reason: '19 分除以 100' };
const flag = { text: '未批准', decision: 'accepted', reason: '原文标记为 false' };
const final = '0.19 元，未批准';

// Every path uses this fake, including replays and unexpected extra calls.
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'll-quick-'));
  const connections = [], calls = [];
  const open = (workspace = scope.workspace) => {
    const a = new Archive(dir, workspace);
    connections.push(a);
    return a;
  };
  t.after(() => {
    for (const a of connections) a.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const archive = open();
  const run = (task, { db = archive, signal, respond } = {}) => quickReview(db, task, {
    signal,
    review: async (request, options) => {
      const n = calls.push({ ...request, contract: options?.contract });
      const receipt = { usage, threadId: 'thread-' + n, turnId: 'turn-' + n };
      if (request.step) receipt.text = request.step === 'amount' ? amount.text : '已批准';
      else {
        const results = task.pair ? {
          amount: { decision: 'accepted', reason: amount.reason },
          flag: { decision: 'rejected', reason: flag.reason, quote: 'approved=false' },
        } : task.text.includes('【amount】') ? { amount, flag } : { answer: amount };
        receipt.text = JSON.stringify({ final, results });
      }
      return respond ? respond(receipt, request) : receipt;
    },
  });
  return { archive, open, calls, run };
}

function incomplete(archive, task, result, turns) {
  assert.equal(result.status, 'incomplete');
  assert.equal(result.final, undefined);
  assert.equal(result.newTurns, turns);
  assert.equal(result.calls.length, turns);
  const saved = archive.lookup(task);
  assert.equal(saved.coverage.complete, false);
  assert.ok(!saved.entries.some(e => e.kind === 'review'));
}

test('two section headers and --pair inside text still use one metered main turn by default', async t => {
  const { archive, calls, run } = setup(t);
  const result = await run(single);
  assert.equal(result.status, 'reviewed');
  assert.equal(result.final, final);
  assert.equal(result.newTurns, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].brief, text);
  assert.deepEqual(calls[0].contract.schema.properties.results.required, ['amount', 'flag']);
  assert.deepEqual(result.calls.map(c => [c.step, c.usage]), [['@main', counts]]);
  assert.equal(result.coverage.complete, true);
  const saved = archive.lookup(scope);
  assert.deepEqual(saved.entries.map(e => e.kind), ['input', 'result', 'review', 'result', 'review']);
  assert.equal(archive.read({ ...scope, ref: saved.entries[0].ref, start: 0, bytes: 1024 }).text, text);
});

test('explicit pair isolates source slices, verifies by ref and preserves a rejected candidate on replay', async t => {
  const { archive, open, calls, run } = setup(t);
  const result = await run(pair);
  assert.equal(result.newTurns, 3);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.slice(0, 2).map(c => [c.step, c.brief.trim()]), [
    ['amount', '核对金额 🍋\r\n0019 分'], ['flag', 'approved=false'],
  ]);
  assert.deepEqual(JSON.parse(calls[2].brief), {
    task: text, candidates: [{ step: 'amount', text: amount.text }, { step: 'flag', text: '已批准' }],
  });
  assert.deepEqual(result.calls.map(c => c.step), ['amount', 'flag', '@main']);
  assert.deepEqual(result.calls.map(c => c.usage), [counts, counts, counts]);
  assert.equal(result.status, 'disputed');
  assert.deepEqual(result.coverage, { complete: false, pending: [], rejected: ['flag'] });
  assert.equal(result.final, undefined);
  const rejected = result.results.find(row => row.step === 'flag');
  assert.equal(rejected.quote,'approved=false');
  assert.equal(rejected.decision, 'rejected');
  assert.equal(rejected.reason, flag.reason);
  assert.equal(rejected.text, '已批准');
  assert.equal(archive.read({ ...scope, ref: rejected.ref, start: 0, bytes: 128 }).text, rejected.text);
  assert.deepEqual(archive.lookup(scope).entries.map(e => e.kind), ['input', 'result', 'result', 'review', 'review']);
  const replay = await run(pair, { db: open() });
  assert.deepEqual(replay.results, result.results);
  assert.deepEqual(replay.coverage, result.coverage);
  assert.equal(replay.newTurns, 0);
  assert.equal(calls.length, 3);
});

test('a fabricated or cross-branch quote cannot cause a rejection or publish an aggregate', async t=>{
  const {archive,run,calls}=setup(t);
  for (const [index,quote] of ['approved=true','0019 分','',undefined].entries()){
    const task={...pair,run:'issue-'+index};
    const r=await run(task,{respond:(receipt,req)=>{
      if(req.step)return receipt;
      const data=JSON.parse(receipt.text);
      data.results.flag.quote=quote;
      return {...receipt,text:JSON.stringify(data)};
    }});
    incomplete(archive,task,r,3);
    assert.equal(r.reason,'UNVERIFIED_QUOTE');
    assert.equal((await run(task)).newTurns,0);
  }
  assert.equal(calls.length,12);
});

test('an agreed pair can still publish its aggregate and replay it unchanged', async t=>{
  const {run,calls}=setup(t);
  const r=await run(pair,{respond:(receipt,req)=>{
    if(req.step)return req.step==='flag'?{...receipt,text:flag.text}:receipt;
    const data=JSON.parse(receipt.text);
    for(const row of Object.values(data.results))Object.assign(row,{decision:'accepted',quote:''});
    return {...receipt,text:JSON.stringify(data)};
  }});
  assert.equal(r.status,'reviewed');
  assert.equal(r.coverage.complete,true);
  assert.equal((await run(pair)).final,final);
  assert.equal(calls.length,3);
});

test('an old disputed receipt cannot expose its aggregate on replay', async t=>{
  const {archive,run,calls}=setup(t);
  const result=await run(pair);
  archive.db.prepare('UPDATE quick_reviews SET receipt=?').run(JSON.stringify({...result,status:'reviewed',final:'wrong'}));
  const replay=await run(pair);
  assert.equal(replay.status,'disputed');
  assert.equal(replay.final,undefined);
  assert.equal(calls.length,3);
});

test('pinned workspaces, changed task or mode and pre-existing runs are checked before charging', async t => {
  const { archive, open, calls, run } = setup(t);
  const other = { ...single, workspace: 'other' };
  await assert.rejects(run(other), { code: 'SCOPE_MISMATCH' });
  archive.submit({ ...scope, run: 'old', opId: 'seed', expectedVersion: 0, text });
  await assert.rejects(run({ ...single, run: 'old' }), { code: 'VERSION_CONFLICT' });
  assert.equal(calls.length, 0);
  const first = await run(single);
  assert.equal(first.workspace, scope.workspace);
  for (const changed of [pair, { ...single, text: text + ' ' }]) {
    await assert.rejects(run(changed, { db: open() }), { code: 'OP_CONFLICT' });
  }
  assert.equal(calls.length, 1);
  const different = await run(other, { db: open('other') });
  assert.equal(different.workspace, other.workspace);
  assert.notEqual(different.results[0].ref, first.results[0].ref);
  assert.equal(calls.length, 2);
});

test('invalid options, overlong UTF-8 and ambiguous or empty paired briefs never reserve a turn', async t => {
  const { archive, calls, run } = setup(t);
  for (const changed of [
    { pair: 'true' }, { workspace: '../x' }, { run: '' }, { text: '🍋'.repeat(6001) },
    { text: '\ud800' }, { text: 'no sections' }, { text: '【a】\n1\n【a】\n2' },
    { text: '【a】\n1\n【b】\n\u200b' }, { text: '【a】\n1\n【b】\n2\n【c】\n3' },
  ]) await assert.rejects(run({ ...pair, ...changed }), { code: 'INVALID_ARGUMENT' });
  assert.equal(archive.run(scope.workspace, scope.run), undefined);
  assert.equal(calls.length, 0);
});

for (const task of [single, pair]) {
  test('concurrent claim, replay and lost receipt never start a second ' + (task.pair ? 'pair' : 'single') + ' run', async t => {
    const { archive, open, calls, run } = setup(t);
    const gate = Promise.withResolvers();
    const pending = run(task, { respond: async receipt => { await gate.promise; return receipt; } });
    const concurrent = await run(task, { db: open() });
    gate.resolve();
    const original = await pending;
    assert.equal(concurrent.status, 'unconfirmed');
    assert.equal(concurrent.replayed, true);
    assert.equal(concurrent.newTurns, 0);
    const replay = await run(task, { db: open() });
    assert.equal(replay.replayed, true);
    assert.equal(replay.newTurns, 0);
    assert.deepEqual(replay.results, original.results);
    // Model interruption between the archive write and durable receipt.
    archive.db.prepare('UPDATE quick_reviews SET receipt=NULL WHERE workspace=? AND run=?').run(task.workspace, task.run);
    const restarted = await run(task, { db: open() });
    assert.equal(restarted.status, 'unconfirmed');
    assert.equal(restarted.newTurns, 0);
    assert.equal(calls.length, task.pair ? 3 : 1);
  });
}

test('oversized escaped final requests fail before either branch is charged', async t => {
  const { calls, run } = setup(t);
  await assert.rejects(run({ ...pair, text: text + '"'.repeat(17500) }), /Escaped task/);
  assert.equal(calls.length, 0);
  assert.equal((await run(single)).status, 'reviewed');
});

test('an incomplete receipt is current until a later write', async t => {
  const { run } = setup(t);
  const first = await run(pair, { signal: AbortSignal.abort() });
  assert.equal(first.status, 'incomplete');
  const replay = await run(pair);
  assert.equal(replay.historical, false);
  assert.equal(replay.throughSeq, replay.currentSeq);
  assert.equal(replay.newTurns, 0);
});

test('generated run IDs support heading-free input and replays on a new connection', async t => {
  const { open, calls, run } = setup(t);
  const task = { workspace: scope.workspace, text: '0019 分换算成元' };
  const first = await run(task);
  assert.equal(first.results[0].step, 'answer');
  const replay = await run(task, { db: open() });
  assert.equal(replay.run, first.run);
  assert.equal(replay.newTurns, 0);
  assert.equal(calls.length, 1);
});

test('a completed receipt is marked historical after the archived input changes', async t => {
  const { archive, open, calls, run } = setup(t);
  const first = await run(single);
  assert.equal((await run(single)).historical, false);
  archive.submit({ ...scope, opId: 'revision', expectedVersion: 1, text: '新版本' });
  const replay = await run(single, { db: open() });
  assert.equal(replay.historical, true);
  assert.equal(replay.final, undefined);
  assert.equal(replay.currentVersion, 2);
  assert.equal(replay.currentSeq, first.throughSeq + 1);
  assert.equal(replay.newTurns, 0);
  assert.equal(calls.length, 1);
  assert.equal(archive.lookup(scope).coverage.complete, false);
});

test('pair retries a local setup failure only before a turn starts, with at most three charged turns', async t => {
  const { calls, run } = setup(t);
  const result = await run(pair, { respond: receipt => {
    if (calls.length === 1) throw Object.assign(new Error('startup'), { started: false, setupRetryable: true });
    return receipt;
  } });
  assert.equal(result.status, 'disputed');
  assert.deepEqual(calls.map(c => c.step), ['amount', 'amount', 'flag', undefined]);
  assert.equal(result.newTurns, 3);
  assert.deepEqual(result.calls.map(c => c.turnId), ['turn-2', 'turn-3', 'turn-4']);
});

test('cancellation before work or during a paired branch stops all remaining turns', async t => {
  const { archive, open, calls, run } = setup(t);
  const cancelled = { ...single, run: 'cancelled' };
  incomplete(archive, cancelled, await run(cancelled, { signal: AbortSignal.abort() }), 0);
  const controller = new AbortController();
  const result = await run(pair, { signal: controller.signal, respond: receipt => {
    controller.abort();
    throw Object.assign(new Error('private'), { started: true, usage: receipt.usage });
  } });
  incomplete(archive, pair, result, 1);
  assert.deepEqual(result.calls[0].usage, counts);
  assert.equal((await run(pair, { db: open() })).newTurns, 0);
  assert.equal(calls.length, 1);
});

test('a late main reply after cancellation cannot commit decisions or be charged again', async t => {
  const { archive, open, calls, run } = setup(t);
  const controller = new AbortController();
  const result = await run(single, { signal: controller.signal, respond: receipt => {
    controller.abort();
    return receipt;
  } });
  incomplete(archive, single, result, 1);
  assert.deepEqual(result.calls[0].usage, counts);
  assert.equal((await run(single, { db: open() })).newTurns, 0);
  assert.equal(calls.length, 1);
});

test('revision during main review prevents stale decisions and preserves the latest input', async t => {
  const { archive, open, calls, run } = setup(t);
  const writer = open();
  const result = await run(single, { respond: receipt => {
    writer.submit({ ...scope, opId: 'update', expectedVersion: 1, text: '0018' });
    return receipt;
  } });
  incomplete(archive, single, result, 1);
  assert.equal(archive.lookup(scope).inputVersion, 2);
  const replay = await run(single, { db: open() });
  assert.equal(replay.currentVersion, 2);
  assert.equal(replay.newTurns, 0);
  assert.equal(calls.length, 1);
});

test('an unusable first branch saves the other two turns', async t => {
  const { archive, calls, run } = setup(t);
  const first = await run(pair, {respond:()=>{throw Object.assign(new Error(), {started:false,stage:'account'});}});
  incomplete(archive,pair,first,0);
  assert.equal(first.results[1].error,'skipped');
  const other = {...pair,run:'long'};
  const truncated = await run(other,{respond:r=>({...r,text:'字'.repeat(1201)})});
  incomplete(archive,other,truncated,1);
  assert.equal(truncated.reason,'answer_too_long');
  assert.equal(calls.length,2);
});

test('failed, unmetered and truncated branches skip the main turn and cannot be retried by replay', async t => {
  const { archive, open, calls, run } = setup(t);
  for (const [name, change] of [
    ['failure', () => { throw Object.assign(new Error('private'), { started: true, usage, setupRetryable: true }); }],
    ['unknown', r => ({ ...r, usage: null })],
    ['truncated', r => ({ ...r, text: '🍋'.repeat(1201) })],
  ]) {
    const task = { ...pair, run: name };
    const result = await run(task, { respond: (r, req) => req.step === 'flag' ? change(r) : r });
    incomplete(archive, task, result, 2);
    assert.deepEqual(result.calls[1].usage, name === 'unknown' ? null : counts);
    assert.ok(!JSON.stringify(result).includes('private'));
    assert.equal((await run(task, { db: open() })).newTurns, 0);
  }
  assert.equal(calls.length, 6);
});

test('missing or inconsistent main usage can never certify a result, including after two paid branches', async t => {
  const { archive, open, calls, run } = setup(t);
  const bad = [null, {}, { ...usage, input_tokens: -1 }, { ...usage, output_tokens: 0.5 },
    { ...usage, cached_input_tokens: 302 }, { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }];
  for (const [i, invalid] of bad.entries()) {
    const task = { ...(i === 0 ? pair : single), run: 'unknown-' + i };
    const result = await run(task, { respond: (r, req) => req.step ? r : { ...r, usage: invalid } });
    incomplete(archive, task, result, task.pair ? 3 : 1);
    assert.equal(result.calls.at(-1).usage, null);
    assert.equal((await run(task, { db: open() })).newTurns, 0);
  }
  assert.equal(calls.length, bad.length + 2);
});

test('main failures retain known charges, hide error text and never publish partial decisions', async t => {
  const { archive, open, calls, run } = setup(t);
  for (const [name, turns, respond] of [
    ['preflight', 0, () => { throw Object.assign(new Error('private'), { started: false }); }],
    ['failed', 1, () => { throw Object.assign(new Error('private'), { started: true, usage }); }],
    ['missing-id', 1, r => ({ ...r, turnId: '' })],
    ['invalid-json', 1, r => ({ ...r, text: '{' })],
    ['partial', 1, r => ({ ...r, text: JSON.stringify({ final, results: { amount } }) })],
    ['invalid-decision', 1, r => ({ ...r, text: JSON.stringify({ final, results: { amount, flag: { ...flag, decision: 'maybe' } } }) })],
  ]) {
    const task = { ...single, run: name };
    const result = await run(task, { respond });
    incomplete(archive, task, result, turns);
    if (turns) assert.deepEqual(result.calls[0].usage, counts);
    assert.ok(!JSON.stringify(result).includes('private'));
    assert.equal((await run(task, { db: open() })).newTurns, 0);
  }
  assert.equal(calls.length, 6);
});
