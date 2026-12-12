import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Archive } from './store.mjs';
import { findTool, invoke } from './tools.mjs';

const start = { expectedVersion: 0, opId: 'start', text: '检查金额和批准状态', steps: ['amount', 'approval'] };
const amount = { step: 'amount', text: '0008 → 0.08 元', decision: 'accepted', reason: '已核对分到元的换算' };
const approval = { step: 'approval', text: '已批准', decision: 'rejected', reason: '原文中 approved=false' };
const batch = { inputVersion: 1, opId: 'both', results: [amount, approval] };
const closed = { pending: [], rejected: [], complete: true };

function fixture(t, files = false) {
  const home = mkdtempSync(join(tmpdir(), 'llsa-branches-'));
  const connections = [];
  t.after(() => {
    for (const archive of connections) archive.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  return () => {
    const archive = new Archive(home, 'sample', files ? home : undefined);
    connections.push(archive);
    return (tool, data = {}) => invoke(archive, findTool('leanlink_' + tool), { workspace: 'sample', run: 'one', ...data });
  };
}

test('newRun saves input and independent decisions once and replays unchanged across connections and revisions', t => {
  const connect = fixture(t), first = connect(), second = connect();
  const newRun = { text: '核对 0008\r\n🍏  ', steps: [...start.steps, 'later'] };
  const request = { ...batch, newRun, expectedSeq: 0 };
  const saved = first('review_results', request);
  assert.equal(saved.throughSeq, 5);
  assert.deepEqual(saved.coverage, { pending: ['later'], rejected: ['approval'], complete: false });
  assert.equal(second('read', { ref: saved.inputRef }).text, newRun.text);
  assert.deepEqual(second('lookup').entries.map(e => e.kind), ['input', 'result', 'review', 'result', 'review']);
  assert.throws(() => second('review_results', { ...request, opId: 'another' }), { code: 'VERSION_CONFLICT' });
  assert.throws(() => second('review_results', { ...request, newRun: { ...newRun, text: 'changed' } }), { code: 'OP_CONFLICT' });
  assert.throws(() => second('review_results', { ...request, results: [amount] }), { code: 'OP_CONFLICT' });
  second('submit', { text: 'updated', opId: 'update', expectedVersion: 1 });
  assert.deepEqual(second('review_results', request), saved);
  assert.equal(first('lookup').throughSeq, 6);
  assert.deepEqual(first('lookup').coverage.pending, newRun.steps);
});

test('newRun failures leave no partial input, plan or decisions', t => {
  const call = fixture(t)();
  const newRun = { text: start.text, steps: start.steps };
  for (const args of [{ inputVersion: 2 }, { expectedSeq: 1 }, { newRun: { ...newRun, steps: ['amount'] } },
    { newRun: { ...newRun, steps: ['amount', 'amount'] } }, { newRun: { ...newRun, text: '\u200b' } },
    { newRun: { ...newRun, text: 'a'.repeat(1048576) } },
    { results: [{ ...amount, text: undefined, ref: 'll1:' + 'a'.repeat(22) }] }]) {
    assert.throws(() => call('review_results', { ...batch, newRun, ...JSON.parse(JSON.stringify(args)) }), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => call('lookup'), { code: 'NOT_FOUND' });
  }
  const saved = call('review_results', { ...batch, newRun });
  assert.equal(saved.throughSeq, 5);
  assert.deepEqual(call('lookup').coverage, saved.coverage);
});

test('one batch preserves separate immutable decisions, partial progress and revision history', t => {
  const connect = fixture(t);
  const call = connect();
  const input = call('submit', start);
  assert.deepEqual(call('submit', start), input);
  assert.deepEqual(call('lookup').coverage.pending, start.steps);
  const result = call('review_results', batch);
  assert.deepEqual(result.coverage, { pending: [], rejected: ['approval'], complete: false });
  assert.equal(result.throughSeq, 5);
  assert.deepEqual(call('lookup').entries.map(e => e.kind), ['input', 'result', 'review', 'result', 'review']);
  assert.deepEqual(call('lookup', { throughSeq: 4 }).coverage.pending, ['approval']);
  assert.equal(call('read', { ref: result.results[0].ref }).text, amount.text);
  assert.equal(call('read', { ref: result.results[1].ref }).text, approval.text);
  const repair = call('checkpoint', { opId: 'fix', step: 'approval', kind: 'result', inputVersion: 1, text: '未批准' });
  assert.deepEqual(call('lookup').coverage.pending, ['approval']);
  const second = connect();
  const approved = { step: 'approval', ref: repair.ref, decision: 'accepted', reason: '修订与 false 一致' };
  assert.deepEqual(second('review_results', { ...batch, opId: 'check', results: [approved] }).coverage, closed);
  assert.deepEqual(call('lookup').coverage, closed);
  assert.deepEqual(call('review_results', batch), result);
  assert.equal(call('lookup').throughSeq, 7);
  call('submit', { ...start, opId: 'revision', expectedVersion: 1, steps: ['amount'] });
  assert.deepEqual(call('lookup').coverage.pending, ['amount']);
  assert.deepEqual(call('lookup', { throughSeq: 7 }).coverage, closed);
  assert.deepEqual(second('review_results', batch), result);
  assert.throws(() => call('review_results', { ...batch, opId: 'late' }), { code: 'STALE_INPUT' });
  assert.throws(() => call('review_results', { ...batch, inputVersion: 2, opId: 'late-ref',
    results: [{ ...approved, step: 'amount' }] }), { code: 'STALE_INPUT' });
});

test('input revisions inherit only the preceding step plan, never its decisions, unless explicitly cleared', t => {
  const connect = fixture(t);
  const call = connect();
  const other = connect();
  call('submit', start);
  const accepted = call('review_results', { ...batch, results: [amount, { ...approval, decision: 'accepted' }] });
  assert.deepEqual(accepted.coverage, closed);
  const revision = { expectedVersion: 1, opId: 'rev', text: '金额改为 0012' };
  const saved = other('submit', revision);
  assert.deepEqual(call('lookup').coverage, { pending: start.steps, rejected: [], complete: false });
  assert.throws(() => call('review_results', { ...batch, opId: 'wrong', inputVersion: 2,
    results: [{ ...amount, step: 'unknown' }] }), { code: 'INVALID_ARGUMENT' });
  const replace = { ...revision, expectedVersion: 2, opId: 'replace', steps: ['approval'] };
  call('submit', replace);
  assert.deepEqual(call('lookup').coverage.pending, ['approval']);
  call('submit', { ...revision, expectedVersion: 3, opId: 'inherit' });
  assert.deepEqual(call('lookup').coverage.pending, ['approval']);
  const clear = { ...revision, expectedVersion: 4, opId: 'clear', steps: [] };
  const cleared = call('submit', clear);
  assert.equal(call('lookup').coverage, undefined);
  call('submit', { ...revision, expectedVersion: 5, opId: 'unplanned' });
  assert.equal(call('lookup').coverage, undefined);
  assert.deepEqual(other('submit', revision), saved);
  assert.deepEqual(other('submit', clear), cleared);
  assert.throws(() => other('submit', { ...revision, steps: start.steps }), { code: 'OP_CONFLICT' });
  assert.deepEqual(other('lookup', { throughSeq: accepted.throughSeq }).coverage, closed);
  assert.deepEqual(other('lookup', { throughSeq: saved.seq }).coverage.pending, start.steps);
  assert.equal(call('lookup').throughSeq, 10);
  call('submit', { run: 'legacy', opId: 'begin', expectedVersion: 0, text: '旧式工单' });
  call('submit', { ...revision, run: 'legacy' });
  assert.equal(call('lookup', { run: 'legacy' }).coverage, undefined);
});

test('workspace lookup lists only minimal run heads in latest activity order and rejects history filters', t => {
  const home = mkdtempSync(join(tmpdir(), 'llsa-run-list-'));
  const archive = new Archive(home);
  const pinned = new Archive(home, 'sample');
  t.after(() => {
    pinned.close();
    archive.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const call = (tool, args = {}) => invoke(archive, findTool('leanlink_' + tool), { workspace: 'sample', ...args });
  const list = args => call('lookup', args);
  assert.deepEqual(list(), { runs: [] });
  call('submit', { ...start, run: 'first' });
  const recorded = call('review_results', { ...batch, run: 'first' });
  call('submit', { ...start, run: 'second' });
  call('submit', { ...start, run: 'first', workspace: 'private' });
  call('submit', { ...start, run: 'secret', workspace: 'private' });
  const second = { run: 'second', inputVersion: 1, throughSeq: 1 };
  const first = { run: 'first', inputVersion: 1, throughSeq: recorded.throughSeq };
  assert.deepEqual(list(), { runs: [second, first] });
  assert.deepEqual(list({ limit: 1, afterSeq: 0, throughSeq: 0 }), { runs: [second] });
  assert.deepEqual(call('review_results', { ...batch, run: 'first' }), recorded);
  assert.deepEqual(list({ limit: 1 }), { runs: [second] });
  const changed = call('submit', { run: 'first', opId: 'revision', expectedVersion: 1, text: '私有正文' });
  assert.deepEqual(list(), { runs: [{ run: 'first', inputVersion: 2, throughSeq: changed.seq }, second] });
  assert.deepEqual(list({ run: 'first' }).coverage.pending, start.steps);
  for (const filters of [{ step: 'amount' }, { afterSeq: 1 }, { throughSeq: 1 }, { limit: 0 }, { limit: 51 }]) {
    assert.throws(() => list(filters), { code: 'INVALID_ARGUMENT' });
  }
  assert.throws(() => invoke(pinned, findTool('leanlink_lookup'), { workspace: 'private' }), { code: 'SCOPE_MISMATCH' });
  assert.throws(() => invoke(archive, findTool('leanlink_lookup'), {}), { code: 'INVALID_ARGUMENT' });
});

test('a bad second item rolls back all entries, retries bind the complete batch and scope', t => {
  const call = fixture(t)();
  assert.throws(() => call('submit', { ...start, steps: ['a', 'a'] }), { code: 'INVALID_ARGUMENT' });
  call('submit', start);
  const ref = call('checkpoint', { opId: 'tmp', inputVersion: 1, step: 'approval', kind: 'result', text: 'a' }).ref;
  const fresh = call('checkpoint', { opId: 'new', inputVersion: 1, step: 'approval', kind: 'result', text: 'b' }).ref;
  const review = { step: 'approval', ref, decision: 'rejected', reason: 'wrong' };
  for (const [item, code] of [
    [review, 'INVALID_TARGET'], [{ ...review, ref: 'll1:AAAAAAAAAAAAAAAAAAAAAA' }, 'NOT_FOUND'],
    [{ ...approval, step: 'wrong' }, 'INVALID_ARGUMENT'], [amount, 'INVALID_ARGUMENT'],
    [{ ...review, text: 'duplicate' }, 'INVALID_ARGUMENT'], [{ ...approval, reason: ' ' }, 'INVALID_ARGUMENT'],
    [{ ...approval, text: ' ' }, 'INVALID_ARGUMENT'], [{ ...approval, text: '中'.repeat(350_000) }, 'INVALID_ARGUMENT'],
  ]) {
    assert.throws(() => call('review_results', { ...batch, results: [amount, item] }), { code });
    assert.equal(call('lookup').throughSeq, 3);
  }
  assert.throws(() => call('review_results', { ...batch, results: [{ ...review, ref: fresh, step: 'amount' }] }), { code: 'INVALID_TARGET' });
  assert.throws(() => call('review_results', { ...batch, workspace: 'elsewhere' }), { code: 'SCOPE_MISMATCH' });
  assert.throws(() => call('review_results', { ...batch, opId: 'start' }), { code: 'OP_CONFLICT' });
  const result = call('review_results', batch);
  assert.throws(() => call('review_results', { ...batch, results: [amount] }), { code: 'OP_CONFLICT' });
  assert.throws(() => call('review_results', { ...batch, results: [amount, { ...approval, reason: 'changed' }] }), { code: 'OP_CONFLICT' });
  assert.throws(() => call('review', { opId: 'double', ref: result.results[0].ref,
    decision: 'accepted', reason: 'again' }), { code: 'ALREADY_REVIEWED' });
  assert.equal(call('lookup').throughSeq, 7);
});

test('blank checkpoint refs cannot be accepted under either review route', t => {
  const call = fixture(t)();
  call('submit', start);
  const { ref } = call('checkpoint', { opId: 'blank', step: 'amount', inputVersion: 1, kind: 'result', text: '  \t\n' });
  const item = { ref, decision: 'accepted', reason: 'wrong' };
  assert.throws(() => call('review', { ...item, opId: 'single' }), { code: 'INVALID_TARGET' });
  assert.throws(() => call('review_results', { ...batch, results: [{ ...item, step: 'amount' }] }), { code: 'INVALID_TARGET' });
  assert.deepEqual(call('lookup').coverage.pending, start.steps);
});

test('Unicode blanks and invisible-only reasons or results cannot mark a branch complete', t => {
  const call = fixture(t)();
  call('submit', { ...start, steps: ['amount'] });
  const save = (opId, text) => call('checkpoint', { opId, inputVersion: 1, step: 'amount', kind: 'result', text });
  const valid = save('valid', amount.text);
  const blanks = ['\u0085', '\u200b', '\u3000', '\u0000\u0001', '\u200d\ufeff\u2066\u2069', '\ufe0f\u034f', '\u2800'];
  for (const [i, text] of blanks.entries()) {
    const bad = { code: 'INVALID_ARGUMENT' };
    assert.throws(() => call('review_results', { ...batch, results: [{ ...amount, text }] }), bad);
    assert.throws(() => call('review_results', { ...batch, results: [{ ...amount, reason: text }] }), bad);
    assert.throws(() => call('review', { opId: 'invalid', ref: valid.ref, decision: 'accepted', reason: text }), bad);
    const { ref } = save('blank-' + i, text);
    const review = { ref, decision: 'accepted', reason: amount.reason };
    assert.throws(() => call('review', { opId: 'single', ...review }), { code: 'INVALID_TARGET' });
    assert.throws(() => call('review_results', { ...batch, results: [{ ...review, step: 'amount' }] }), { code: 'INVALID_TARGET' });
    assert.equal(call('read', { ref }).text, text);
  }
  const before = call('lookup');
  assert.equal(before.throughSeq, 2 + blanks.length);
  assert.deepEqual(before.coverage.pending, ['amount']);
  // Blank evidence can still be recorded and explicitly rejected for correction.
  call('review', { opId: 'reject', ref: before.entries.at(-1).ref, decision: 'rejected', reason: '空白结果' });
  assert.deepEqual(call('lookup').coverage.rejected, ['amount']);
  const text = '\ufeff\u0085金额 0008\u200b 👩‍💻\r\n';
  const reason = '金额\u200d已核对\u3000';
  const approved = call('review_results', { ...batch, results: [{ ...amount, text, reason }] });
  assert.deepEqual(approved.coverage, closed);
  assert.equal(call('read', { ref: approved.results[0].ref }).text, text);
  assert.equal(call('lookup', { limit: 50 }).entries.at(-1).reason, reason);
});

test('expectedSeq fences stale batches once per transaction and preserves exact receipts', t => {
  const connect = fixture(t);
  const a = connect();
  const b = connect();
  const guarded = { ...batch, expectedSeq: 1 };
  assert.throws(() => a('review_results', { ...guarded, expectedSeq: 0 }), { code: 'NOT_FOUND' });
  a('submit', start);
  for (const expectedSeq of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
    assert.throws(() => a('review_results', { ...guarded, expectedSeq }), { code: 'INVALID_ARGUMENT' });
  }
  for (const expectedSeq of [0, 2]) {
    assert.throws(() => a('review_results', { ...guarded, expectedSeq }), { code: 'SEQ_CONFLICT', details: { throughSeq: 1 } });
  }
  const first = a('review_results', guarded);
  assert.equal(first.throughSeq, 5);
  const other = { ...guarded, opId: 'competing', results: [amount, { ...approval, decision: 'accepted' }] };
  assert.throws(() => b('review_results', other), { code: 'SEQ_CONFLICT', details: { throughSeq: 5 } });
  assert.deepEqual(b('review_results', guarded), first);
  assert.throws(() => b('review_results', { ...guarded, expectedSeq: 5 }), { code: 'OP_CONFLICT' });
  assert.throws(() => b('review_results', batch), { code: 'OP_CONFLICT' });
  const now = b('lookup');
  assert.equal(now.throughSeq, 5);
  assert.deepEqual(now.coverage, first.coverage);
  const refreshed = b('review_results', { ...other, expectedSeq: now.throughSeq });
  assert.equal(refreshed.throughSeq, 9);
  assert.deepEqual(refreshed.coverage, closed);
  b('submit', { ...start, expectedVersion: 1, opId: 'revise' });
  assert.deepEqual(a('review_results', guarded), first);
  assert.deepEqual(a('lookup').coverage.pending, start.steps);
  assert.equal(a('lookup').throughSeq, 10);
});

test('expectedSeq covers other steps, saved refs and mixed batches without affecting legacy calls', t => {
  const connect = fixture(t);
  const a = connect();
  const b = connect();
  a('submit', start);
  const { ref, seq } = a('checkpoint', { opId: 'saved', inputVersion: 1, step: 'amount', kind: 'result', text: amount.text });
  const saved = { step: 'amount', ref, decision: 'accepted', reason: amount.reason };
  const mixed = { ...batch, expectedSeq: seq, results: [saved, approval] };
  const note = b('checkpoint', { opId: 'note', inputVersion: 1, step: 'approval', text: '待核对' });
  assert.throws(() => a('review_results', mixed), { code: 'SEQ_CONFLICT', details: { throughSeq: note.seq } });
  assert.equal(b('lookup').throughSeq, note.seq);
  const fresh = { ...mixed, expectedSeq: note.seq };
  assert.throws(() => a('review_results', { ...fresh, results: [saved, { ...approval, step: 'unplanned' }] }),
    { code: 'INVALID_ARGUMENT' });
  assert.equal(b('lookup').throughSeq, note.seq);
  const receipt = a('review_results', fresh);
  assert.equal(receipt.throughSeq, note.seq + 3);
  const legacy = b('review_results', { ...batch, opId: 'unguarded', results: [{ ...approval, decision: 'accepted' }] });
  assert.deepEqual(legacy.coverage, closed);
  assert.deepEqual(b('review_results', fresh), receipt);
  assert.equal(a('lookup').throughSeq, legacy.throughSeq);
});

test('approved file with the same step cannot complete or supersede the branch', t => {
  const call = fixture(t, true)();
  call('submit', { ...start, steps: ['amount'] });
  const { ref } = call('checkpoint', { opId: 'note', step: 'amount', kind: 'result', inputVersion: 1, text: amount.text });
  call('plan_artifacts', { inputVersion: 1, opId: 'plan', outputs: [{ step: 'amount', path: 'amount.txt' }] });
  const file = call('stage_artifact', { inputVersion: 1, opId: 'stage', step: 'amount', text: '0.08' });
  call('review_artifacts', { inputVersion: 1, opId: 'file', reviews: [
    { ref: file.ref, decision: 'accepted', reason: 'file checked' },
  ] });
  assert.deepEqual(call('lookup').coverage.pending, ['amount']);
  const result = call('review_results', { ...batch, results: [
    { step: 'amount', ref, decision: 'accepted', reason: 'branch checked' },
  ] });
  assert.deepEqual(result.coverage, closed);
});

test('batch review cannot approve staged files and unplanned legacy runs have no completion claim', t => {
  const call = fixture(t, true)();
  const { steps, ...legacy } = start;
  call('submit', legacy);
  call('plan_artifacts', { inputVersion: 1, opId: 'plan', outputs: [{ step: 'approval', path: 'status.txt' }] });
  const stage = call('stage_artifact', { inputVersion: 1, opId: 'stage', step: 'approval', text: 'true' });
  assert.throws(() => call('review_results', { ...batch, opId: 'plan' }), { code: 'OP_CONFLICT' });
  assert.throws(() => call('review_results', { ...batch, results: [amount,
    { step: 'approval', ref: stage.ref, decision: 'accepted', reason: 'checked' }] }), { code: 'INVALID_TARGET' });
  assert.equal(call('lookup').throughSeq, 2);
  assert.equal(call('review_results', { ...batch, results: [amount] }).coverage, undefined);
  assert.equal(call('lookup').coverage, undefined);
  assert.equal(call('artifact_status', { inputVersion: 1 }).steps[0].status, 'staged');
});
