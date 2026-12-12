import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Archive } from './store.mjs';
import { findTool, invoke } from './tools.mjs';

const scope = { workspace: 'work', run: 'example' };
const current = { ...scope, inputVersion: 1 };
const accepted = ref => ({ ref, decision: 'accepted', reason: 'Verified against the declared outcome.' });

async function fixture(t) {
  const jsRoot = await mkdtemp(join(tmpdir(), 'leanlink-artifact-flow-'));
  const root = join(jsRoot, 'output');
  const home = join(jsRoot, 'archive');
  await mkdir(root);
  const archive = new Archive(home, scope.workspace, root);
  t.after(async () => {
    archive.close();
    await rm(jsRoot, { recursive: true, force: true });
  });
  archive.submit({ ...scope, expectedVersion: 0, opId: 'original', text: 'Produce the declared artifacts.' });
  return { archive, flow: archive.artifacts, root, home };
}

test('a default bundle shares one budget across live candidates and skips approved, invalid and missing bodies', async t => {
  const { archive, flow } = await fixture(t);
  const bundle = args => invoke(archive, findTool('leanlink_review_bundle'), { ...current, ...args });
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [
    { step: 'one', path: 'one.txt' }, { step: 'two', path: 'two.txt' },
    { step: 'bad', path: 'bad.md', checks: { headings: ['Findings'] } }, { step: 'later', path: 'later.txt' },
  ] });
  const stage = (step, text, opId = step) => flow.stageArtifact({ ...current, step, opId, text });
  const first = stage('one', 'A'.repeat(20000));
  const second = stage('two', 'B'.repeat(20000));
  stage('bad', 'No heading');
  assert.equal(bundle({ selections: [] }).items.length, 0);
  const small = bundle({ maxBytes: 100 });
  assert.equal(small.evidenceBytes, 100);
  assert.deepEqual(small.items.map(item => item.range.nextStart), [50, 50]);
  assert.deepEqual(small.steps.map(step => step.status), ['staged', 'staged', 'invalid', 'pending']);
  assert.deepEqual(small.steps[0].unread, { start: 50, bytes: 16384 });
  const approve = () => flow.reviewArtifacts({ ...current, opId: 'review', reviews: [accepted(first.ref),
    { ref: second.ref, decision: 'rejected', reason: 'Missing numbers' }] });
  assert.throws(approve, { code: 'ARTIFACT_REVIEW_INCOMPLETE' });
  const next = archive.read({ ...scope, ref: first.ref, ...small.steps[0].unread });
  archive.read({ ...scope, ref: first.ref, start: next.nextStart, bytes: 16384 });
  approve();
  assert.deepEqual(bundle({}).items, []);
  const revised = stage('two', 'B 2026', 'repair');
  const repair = bundle({});
  assert.deepEqual(repair.items.map(item => item.ref), [revised.ref]);
  assert.equal(repair.items[0].range.text, 'B 2026');
  assert.equal(repair.items[0].range.nextStart, null);
});

test('ordinary reads issue scoped range receipts usable for later artifact reviews', async t => {
  const { archive, flow, home, root } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'read-plan', outputs: [
    { step: 'code', path: 'code.js' }, { step: 'other', path: 'other.js' },
  ] });
  const original = flow.stageArtifact({ ...current, opId: 'read-v1', step: 'code', text: 'A🙂BC\nold tail' });
  const other = flow.stageArtifact({ ...current, opId: 'read-other', step: 'other', text: 'A🙂BC\nold tail' });
  const page = archive.read({ ...scope, ref: original.ref, start: 0, bytes: 3 });
  assert.equal(page.text, 'A🙂');
  assert.equal(page.bytes, 5);
  assert.match(page.readToken, /^lr1:[A-Za-z0-9_-]{22}$/);
  assert.equal(archive.read({ ...scope, ref: original.ref, start: 0, bytes: 3 }).readToken, page.readToken);
  assert.throws(() => archive.read({ ...scope, ref: original.ref, start: 2, bytes: 2 }), { code: 'INVALID_CURSOR' });
  assert.throws(() => archive.read({ workspace: scope.workspace, run: 'another', ref: original.ref, start: 0, bytes: 3 }), { code: 'NOT_FOUND' });
  const revised = flow.stageArtifact({ ...current, opId: 'read-v2', step: 'code', text: 'A🙂BC\nnew tail' });
  const select = (token, bytes) => ({ step: 'code', priorRef: original.ref, priorReadToken: token, range: { start: 0, bytes } });
  const reused = flow.reviewBundle({ ...current, selections: [select(page.readToken, 5)], maxBytes: 1 });
  assert.equal(reused.items[0].range.status, 'unchanged');
  assert.equal(reused.items[0].range.priorRef, original.ref);
  assert.equal(reused.evidenceBytes, 0);
  const uncovered = flow.reviewBundle({ ...current, selections: [select(page.readToken, 6)], maxBytes: 6 });
  assert.equal(uncovered.items[0].range.text, 'A🙂B');
  const forged = flow.reviewBundle({ ...current, selections: [select('lr1:AAAAAAAAAAAAAAAAAAAAAA', 5)], maxBytes: 6 });
  assert.equal(forged.items[0].range.text, 'A🙂');
  assert.throws(() => flow.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: other.ref,
    priorReadToken: page.readToken, range: { bytes: 5 } }], maxBytes: 10 }), { code: 'INVALID_TARGET' });
  const empty = archive.read({ ...scope, ref: revised.ref, start: Buffer.byteLength('A🙂BC\nnew tail'), bytes: 3 });
  assert.equal(Object.hasOwn(empty, 'readToken'), false);
  const inputRef = archive.db.prepare("SELECT ref FROM entries WHERE workspace = ? AND run = ? AND kind = 'input'")
    .get(scope.workspace, scope.run).ref;
  const input = archive.read({ ...scope, ref: inputRef, start: 0, bytes: 4096 });
  assert.equal(Object.hasOwn(input, 'readToken'), false);
  const reopened = new Archive(home, scope.workspace, root);
  try {
    const again = reopened.artifacts.reviewBundle({ ...current, selections: [select(page.readToken, 5)], maxBytes: 1 });
    assert.equal(again.items[0].range.status, 'unchanged');
  } finally {
    reopened.close();
  }
  archive.submit({ ...scope, expectedVersion: 1, opId: 'new-input', text: 'Revised authorized input' });
  flow.planArtifacts({ ...scope, inputVersion: 2, opId: 'new-plan', outputs: [{ step: 'code', path: 'new-code.js' }] });
  flow.stageArtifact({ ...scope, inputVersion: 2, opId: 'new-stage', step: 'code', text: 'A🙂BC\nnew tail' });
  assert.throws(() => flow.reviewBundle({ ...scope, inputVersion: 2, selections: [select(page.readToken, 5)], maxBytes: 6 }), { code: 'INVALID_TARGET' });
});

test('existing archives without range receipt table are migrated on artifact startup', async t => {
  const { archive, flow, home, root } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'migration-plan', outputs: [{ step: 'code', path: 'code.js' }] });
  const item = flow.stageArtifact({ ...current, opId: 'migration-stage', step: 'code', text: 'hello' });
  archive.db.exec('DROP TABLE artifact_range_reads');
  const reopened = new Archive(home, scope.workspace, root);
  try {
    const page = reopened.read({ ...scope, ref: item.ref, start: 0, bytes: 3 });
    assert.equal(page.text, 'hel');
    assert.match(page.readToken, /^lr1:/u);
  } finally {
    reopened.close();
  }
});

test('range reuse requires previously returned bytes from the same artifact and scope', async t => {
  const { flow, home, root } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'range-plan', outputs: [
    { step: 'code', path: 'code.js' }, { step: 'other', path: 'other.js' },
  ] });
  const old = flow.stageArtifact({ ...current, opId: 'range-v1', step: 'code', text: 'A🙂BC\nold tail' });
  const other = flow.stageArtifact({ ...current, opId: 'range-other', step: 'other', text: 'A🙂BC\nold tail' });
  const partial = flow.reviewBundle({ ...current, selections: [{ step: 'code', range: { start: 0, bytes: 6 } }], maxBytes: 2 });
  assert.equal(partial.items[0].range.text, 'A');
  const first = flow.reviewBundle({ ...current, selections: [{ step: 'code', range: { start: 0, bytes: 6 } }], maxBytes: 6 });
  assert.equal(first.items[0].range.text, 'A🙂B');
  const token = first.items[0].range.readToken;
  assert.match(token, /^lr1:/);
  const revised = flow.stageArtifact({ ...current, opId: 'range-v2', step: 'code', text: 'A🙂BC\nnew tail' });
  const tooShort = flow.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: old.ref, priorReadToken: partial.items[0].range.readToken, range: { start: 0, bytes: 6 } }], maxBytes: 6 });
  assert.equal(tooShort.items[0].range.text, 'A🙂B');
  const repeated = flow.reviewBundle({ ...current, selections: [{ step: 'code', range: { start: 0, bytes: 6 } }], maxBytes: 6 });
  assert.equal(repeated.items[0].range.readToken, tooShort.items[0].range.readToken);
  const forged = flow.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: old.ref, priorReadToken: 'lr1:AAAAAAAAAAAAAAAAAAAAAA', range: { start: 0, bytes: 6 } }], maxBytes: 6 });
  assert.equal(forged.items[0].range.text, 'A🙂B');
  const reused = flow.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: old.ref, priorReadToken: token, range: { start: 0, bytes: 6 } }], maxBytes: 1 });
  assert.equal(reused.evidenceBytes, 0);
  const { readToken: nextToken, ...unchanged } = reused.items[0].range;
  assert.deepEqual(unchanged, { status: 'unchanged', priorRef: old.ref, start: 0, end: 6, totalBytes: Buffer.byteLength('A🙂BC\nnew tail'), nextStart: 6 });
  const notRead = flow.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: old.ref, priorReadToken: token, range: { start: 0, bytes: 7 } }], maxBytes: 20 });
  assert.equal(notRead.items[0].range.text, 'A🙂BC');
  assert.equal(notRead.items[0].range.status, 'complete');
  const noToken = flow.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: old.ref, range: { start: 0, bytes: 6 } }], maxBytes: 20 });
  assert.equal(noToken.items[0].range.text, 'A🙂B');
  assert.throws(() => flow.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: other.ref, priorReadToken: token, range: { start: 0, bytes: 6 } }], maxBytes: 20 }), { code: 'INVALID_TARGET' });
  assert.throws(() => flow.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: old.ref, priorReadToken: token, range: { start: 2, bytes: 2 } }], maxBytes: 20 }), { code: 'INVALID_CURSOR' });
  const reopened = new Archive(home, scope.workspace, root);
  try {
    const changed = reopened.artifacts.stageArtifact({ ...current, opId: 'range-v3', step: 'code', text: 'A🙂BX\nnew tail' });
    const direct = reopened.artifacts.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: revised.ref, priorReadToken: notRead.items[0].range.readToken, range: { start: 0, bytes: 7 } }], maxBytes: 20 });
    assert.equal(direct.items[0].ref, changed.ref);
    assert.equal(direct.items[0].range.text, 'A🙂BX');
    const stillSame = reopened.artifacts.reviewBundle({ ...current, selections: [{ step: 'code', priorRef: revised.ref, priorReadToken: nextToken, range: { start: 0, bytes: 6 } }], maxBytes: 1 });
    assert.equal(stillSame.items[0].range.status, 'unchanged');
  } finally { reopened.close(); }
});

test('stages immutable evidence and requires the latest valid receipt for atomic review and delivery', async t => {
  const { archive, flow, root } = await fixture(t);
  const checks = { headings: ['Result'] };
  const plan = { ...current, opId: 'plan', outputs: [{ step: 'first', path: 'one.md', checks },
    { step: 'second', path: 'nested/two.md', checks }] };
  assert.equal(flow.planArtifacts(plan).status, 'planned');
  assert.deepEqual(flow.planArtifacts(plan).outputs, plan.outputs);
  assert.throws(() => archive.checkpoint({ ...current, opId: 'plan', step: 'first', kind: 'result', text: 'collision' }),
    { code: 'OP_CONFLICT' });
  const stage = { ...current, opId: 'stage-first', step: 'first', text: '## Result\n\n精确原文\n', summary: 'first done' };
  const first = flow.stageArtifact(stage);
  assert.equal(first.status, 'staged');
  assert.deepEqual(flow.stageArtifact(stage), first);
  const bad = flow.stageArtifact({ ...stage, opId: 'stage-second', step: 'second', text: 'Missing the heading' });
  assert.equal(bad.status, 'invalid');
  assert.equal(bad.issues[0].code, 'missing_heading');
  assert.throws(() => flow.reviewArtifacts({ ...current, opId: 'batch', reviews: [accepted(first.ref), accepted(bad.ref)] }),
    { code: 'ARTIFACT_INVALID' });
  assert.throws(() => flow.deliverArtifacts({ ...current, opId: 'deliver' }), { code: 'ARTIFACT_NOT_APPROVED' });
  await assert.rejects(readFile(join(root, 'one.md')), { code: 'ENOENT' });
  const ready = flow.stageArtifact({ ...stage, opId: 'fix-second', step: 'second', text: '## Result\n\nSecond artifact\n' });
  assert.throws(() => flow.reviewArtifacts({ ...current, opId: 'batch', reviews: [accepted(bad.ref)] }),
    { code: 'INVALID_TARGET' });
  const review = { ...current, opId: 'batch', reviews: [accepted(first.ref), accepted(ready.ref)] };
  assert.deepEqual(flow.reviewArtifacts(review).reviews.map(item => item.decision), ['accepted', 'accepted']);
  assert.deepEqual(flow.reviewArtifacts(review).reviews.map(item => item.ref), [first.ref, ready.ref]);
  const status = flow.artifactStatus(current);
  assert.deepEqual(status.steps.map(step => step.status), ['approved', 'approved']);
  assert.equal(status.steps[0].summary, 'first done');
  assert.equal(Object.hasOwn(status.steps[0], 'text'), false);
  assert.equal(archive.read({ ...scope, ref: first.ref, start: 0, bytes: 4096 }).text, stage.text);
  assert.equal(archive.read({ ...scope, ref: bad.ref, start: 0, bytes: 4096 }).text, 'Missing the heading');
  const delivery = { ...current, opId: 'deliver' };
  const received = flow.deliverArtifacts(delivery);
  assert.equal(received.status, 'delivered');
  assert.deepEqual(flow.deliverArtifacts(delivery), received);
  const content = await readFile(join(root, 'one.md'));
  assert.equal(content.toString('utf8'), stage.text);
  assert.equal(received.receipts[0].sha256, createHash('sha256').update(content).digest('hex'));
  assert.equal(flow.artifactStatus(current).status, 'delivered');
  assert.equal(archive.submit({ ...scope, expectedVersion: 1, opId: 'revision', text: 'Revise both artifacts.' }).inputVersion, 2);
  assert.throws(() => flow.artifactStatus(current), { code: 'STALE_INPUT' });
  assert.equal(archive.read({ ...scope, ref: first.ref, start: 0, bytes: 4096 }).text, stage.text);
});

test('both publication entry points recheck previously approved snapshots before freezing the plan', async t => {
  const { archive, flow, root } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [
    { step: 'report', path: 'report.md', checks: { headings: ['Result'] } },
  ] });
  const good = flow.stageArtifact({ ...current, opId: 'stage', step: 'report', text: '## Result\n\nOld report\n' });
  flow.reviewArtifacts({ ...current, opId: 'review', reviews: [accepted(good.ref)] });

  // Model a snapshot that an earlier validator marked valid but would now reject.
  const rows = archive.db.prepare('SELECT outputs FROM artifact_plans WHERE workspace = ? AND run = ? AND input_version = ?');
  const outputs = JSON.parse(rows.get(scope.workspace, scope.run, current.inputVersion).outputs);
  outputs[0].checks.headings.push('Evidence');
  archive.db.prepare('UPDATE artifact_plans SET outputs = ? WHERE workspace = ? AND run = ? AND input_version = ?')
    .run(JSON.stringify(outputs), scope.workspace, scope.run, current.inputVersion);
  assert.throws(() => flow.deliverArtifacts({ ...current, opId: 'legacy' }), { code: 'ARTIFACT_INVALID' });
  assert.throws(() => flow.finalizeArtifacts({ ...current, opId: 'final', reviews: [] }), { code: 'ARTIFACT_INVALID' });
  assert.equal(flow.artifactStatus(current).status, 'planned');
  await assert.rejects(readFile(join(root, 'report.md')), { code: 'ENOENT' });
});

test('destination conflict preserves existing output and retries a partial publication without overwriting edits', async t => {
  const { archive, flow, root } = await fixture(t);
  const a = join(root, 'a.md');
  const b = join(root, 'b.md');
  await writeFile(b, 'prior content');
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [{ step: 'a', path: 'a.md' }, { step: 'b', path: 'b.md' }] });
  const refs = ['a', 'b'].map(step =>
    flow.stageArtifact({ ...current, opId: `stage-${step}`, step, text: `Produced ${step}\n` }).ref);
  flow.reviewArtifacts({ ...current, opId: 'review', reviews: refs.map(accepted) });
  await writeFile(b, 'external change');
  const delivery = { ...current, opId: 'deliver' };
  assert.throws(() => flow.deliverArtifacts(delivery), { code: 'ARTIFACT_CONFLICT' });
  assert.equal(flow.artifactStatus(current).status, 'planned');
  await assert.rejects(readFile(a), { code: 'ENOENT' });
  assert.equal(await readFile(b, 'utf8'), 'external change');

  // Simulate a process stopping after its durable intent and first exact file write.
  archive.db.prepare('UPDATE artifact_plans SET publishing = 1 WHERE workspace = ? AND run = ? AND input_version = ?')
    .run(scope.workspace, scope.run, current.inputVersion);
  await writeFile(a, 'Produced a\n');
  assert.throws(() => flow.stageArtifact({ ...current, opId: 'must-stay-frozen', step: 'a', text: 'Another revision' }),
    { code: 'ARTIFACT_PLAN_LOCKED' });
  assert.throws(() => flow.assertCanRevise(scope.workspace, scope.run, 1), { code: 'ARTIFACT_PLAN_LOCKED' });
  const partial = flow.deliverArtifacts(delivery);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.receipts.map(receipt => receipt.step), ['a']);
  assert.equal(partial.error.code, 'ARTIFACT_CONFLICT');
  assert.equal(await readFile(b, 'utf8'), 'external change');
  await writeFile(b, 'prior content');
  const delivered = flow.deliverArtifacts(delivery);
  assert.equal(delivered.status, 'delivered');
  assert.deepEqual(delivered.receipts.map(receipt => receipt.step), ['a', 'b']);
  assert.equal(await readFile(b, 'utf8'), 'Produced b\n');
  assert.doesNotThrow(() => flow.assertCanRevise(scope.workspace, scope.run, 1));
});

test('reopening an archive preserves the root binding and prevents unscoped review bypass', async t => {
  const { flow, root, home } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [{ step: 'a', path: 'a.md' }] });
  const result = flow.stageArtifact({ ...current, opId: 'stage', step: 'a', text: 'Produced' });

  const disabled = new Archive(home, scope.workspace);
  try {
    assert.throws(() => disabled.artifacts.artifactStatus(current), { code: 'ARTIFACT_SCOPE_REQUIRED' });
    assert.throws(() => disabled.review({ ...scope, ...accepted(result.ref), opId: 'bypass' }), { code: 'INVALID_TARGET' });
    const disabledRead = disabled.read({ ...scope, ref: result.ref, start: 0, bytes: 4096 });
    assert.equal(disabledRead.text, 'Produced');
    assert.equal(Object.hasOwn(disabledRead, 'readToken'), false);
  } finally {
    disabled.close();
  }

  const otherRoot = join(root, 'other');
  await mkdir(otherRoot);
  const changed = new Archive(home, scope.workspace, otherRoot);
  try {
    assert.throws(() => changed.artifacts.artifactStatus(current), { code: 'ARTIFACT_SCOPE_MISMATCH' });
  } finally {
    changed.close();
  }
});

test('finalization rolls back all new approvals when an artifact or destination fails preflight', async t => {
  const { archive, flow, root } = await fixture(t);
  const firstFile = join(root, 'a.md');
  const secondFile = join(root, 'b.md');
  await writeFile(secondFile, 'prior content');
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [
    { step: 'a', path: 'a.md' },
    { step: 'b', path: 'b.md', checks: { headings: ['Result'] } },
  ] });
  const a = flow.stageArtifact({ ...current, opId: 'stage-a', step: 'a', text: 'First\n' });
  const bad = flow.stageArtifact({ ...current, opId: 'stage-b-invalid', step: 'b', text: 'Missing heading\n' });
  const finalize = { ...current, opId: 'finalize', reviews: [accepted(a.ref), accepted(bad.ref)] };
  assert.throws(() => flow.finalizeArtifacts(finalize), { code: 'ARTIFACT_INVALID' });
  assert.throws(() => flow.finalizeArtifacts({ ...finalize, reviews: [accepted(a.ref)] }), { code: 'ARTIFACT_NOT_APPROVED' });
  assert.throws(() => flow.finalizeArtifacts({
    ...finalize, reviews: [{ ...accepted(a.ref), decision: 'rejected' }],
  }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(flow.artifactStatus(current).steps.map(step => step.status), ['staged', 'invalid']);

  const b = flow.stageArtifact({ ...current, opId: 'stage-b-valid', step: 'b', text: '## Result\nSecond\n' });
  assert.throws(() => flow.finalizeArtifacts(finalize), { code: 'INVALID_TARGET' });
  const valid = { ...finalize, reviews: [accepted(a.ref), accepted(b.ref)] };
  await writeFile(secondFile, 'external edit');
  assert.throws(() => flow.finalizeArtifacts(valid), { code: 'ARTIFACT_CONFLICT' });
  assert.equal(flow.artifactStatus(current).status, 'planned');
  assert.deepEqual(flow.artifactStatus(current).steps.map(step => step.status), ['staged', 'staged']);
  await assert.rejects(readFile(firstFile), { code: 'ENOENT' });
  assert.equal(await readFile(secondFile, 'utf8'), 'external edit');
  await writeFile(secondFile, 'prior content');
  const result = flow.finalizeArtifacts(valid);
  assert.equal(result.status, 'delivered');
  assert.deepEqual(result.reviews.map(review => review.ref), [a.ref, b.ref]);
  assert.deepEqual(result.receipts.map(receipt => receipt.sha256), [a.sha256, b.sha256]);
  assert.deepEqual(flow.finalizeArtifacts(valid), result);
  assert.throws(() => flow.finalizeArtifacts({ ...valid, reviews: [] }), { code: 'OP_CONFLICT' });
  assert.equal(await readFile(firstFile, 'utf8'), 'First\n');
  assert.equal(await readFile(secondFile, 'utf8'), '## Result\nSecond\n');
  archive.submit({ ...scope, expectedVersion: 1, opId: 'new-input', text: 'Revise the outputs.' });
  assert.deepEqual(flow.finalizeArtifacts(valid), result);
  assert.throws(() => flow.finalizeArtifacts({ ...valid, opId: 'stale-finalization' }), { code: 'STALE_INPUT' });
});

test('finalization resumes a persisted intent and preserves committed reviews and write receipts', async t => {
  const { flow, home, root } = await fixture(t);
  const firstFile = join(root, 'a.md');
  const secondFile = join(root, 'b.md');
  await writeFile(secondFile, 'prior content');
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [{ step: 'a', path: 'a.md' }, { step: 'b', path: 'b.md' }] });
  const a = flow.stageArtifact({ ...current, opId: 'stage-a', step: 'a', text: 'First\n' });
  const b = flow.stageArtifact({ ...current, opId: 'stage-b', step: 'b', text: 'Second\n' });
  flow.reviewArtifacts({ ...current, opId: 'already-approved', reviews: [accepted(a.ref)] });
  assert.throws(() => flow.finalizeArtifacts({ ...current, opId: 'nothing-to-review', reviews: [] }),
    { code: 'ARTIFACT_NOT_APPROVED' });
  const request = { ...current, opId: 'finalize', reviews: [accepted(b.ref)] };

  // Stop immediately after the new reviews and frozen publication intent commit.
  flow.deliverArtifacts = () => { throw new Error('simulated process interruption'); };
  assert.throws(() => flow.finalizeArtifacts(request), /simulated process interruption/u);
  assert.equal(flow.artifactStatus(current).status, 'publishing');
  assert.deepEqual(flow.artifactStatus(current).steps.map(step => step.status), ['approved', 'approved']);

  const resumed = new Archive(home, scope.workspace, root);
  try {
    await writeFile(firstFile, 'First\n');
    await writeFile(secondFile, 'external edit during interruption');
    const partial = resumed.artifacts.finalizeArtifacts(request);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.error.code, 'ARTIFACT_CONFLICT');
    assert.deepEqual(partial.receipts.map(receipt => receipt.sha256), [a.sha256]);
    assert.deepEqual(partial.reviews.map(review => review.ref), [b.ref]);
    assert.deepEqual(resumed.artifacts.finalizeArtifacts(request), partial);
    assert.equal(await readFile(secondFile, 'utf8'), 'external edit during interruption');

    await writeFile(secondFile, 'prior content');
    const result = resumed.artifacts.finalizeArtifacts(request);
    assert.equal(result.status, 'delivered');
    assert.deepEqual(result.receipts.map(receipt => receipt.sha256), [a.sha256, b.sha256]);
    assert.deepEqual(result.reviews, partial.reviews);
    assert.deepEqual(resumed.artifacts.finalizeArtifacts(request), result);
    assert.deepEqual(resumed.artifacts.finalizeArtifacts({ ...current, opId: 'historical-delivery', reviews: [] }),
      { ...result, reviews: [] });
    assert.equal(resumed.lookup({ ...scope, afterSeq: 0, limit: 20 }).entries.filter(event => event.kind === 'review').length, 2);
    assert.equal(await readFile(secondFile, 'utf8'), 'Second\n');
  } finally {
    resumed.close();
  }
});

test('already approved outputs permit a review-free finalization and a racing retry shares the result', async t => {
  const { flow, home, root } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [{ step: 'a', path: 'a.md' }] });
  const a = flow.stageArtifact({ ...current, opId: 'stage-a', step: 'a', text: 'Approved content\n' });
  flow.reviewArtifacts({ ...current, opId: 'already-approved', reviews: [accepted(a.ref)] });
  const request = { ...current, opId: 'finalize', reviews: [] };
  const publish = flow.deliverArtifacts.bind(flow);
  let concurrent;
  flow.deliverArtifacts = args => {
    // Interleave a second archive connection after the first caller commits its intent.
    const other = new Archive(home, scope.workspace, root);
    try {
      concurrent = other.artifacts.finalizeArtifacts(request);
    } finally {
      other.close();
    }
    return publish(args);
  };
  const result = flow.finalizeArtifacts(request);
  assert.deepEqual(result, concurrent);
  assert.equal(result.status, 'delivered');
  assert.deepEqual(result.reviews, []);
  assert.deepEqual(result.receipts.map(receipt => receipt.sha256), [a.sha256]);
  assert.equal(await readFile(join(root, 'a.md'), 'utf8'), 'Approved content\n');
});

test('beginning an artifact run atomically archives exact input and freezes the plan', async t => {
  const { archive, flow, root } = await fixture(t);
  const target = { workspace: scope.workspace, run: 'atomic-setup' };
  const text = '\uFEFF任务原文 🧪\r\n保留换行\r\n';
  const start = { ...target, opId: 'begin', expectedVersion: 0, text,
    outputs: [{ step: 'draft', path: 'blocked' }] };
  await mkdir(join(root, 'blocked'));
  assert.throws(() => flow.beginArtifactRun(start), { code: 'ARTIFACT_PATH_UNSAFE' });
  assert.equal(archive.run(target.workspace, target.run), undefined);
  assert.equal(flow.hasOperation(target.workspace, target.run, start.opId), false);

  const valid = { ...start, outputs: [{ step: 'draft', path: 'notes\\draft.md' }] };
  const begun = flow.beginArtifactRun(valid);
  assert.equal(begun.inputVersion, 1);
  assert.equal(begun.status, 'planned');
  assert.deepEqual(flow.beginArtifactRun({ ...valid, outputs: [{ step: 'draft', path: 'notes/draft.md' }] }), begun);
  assert.equal(archive.read({ ...target, ref: begun.inputRef, start: 0, bytes: 4096 }).text, text);
  assert.deepEqual(flow.artifactStatus({ ...target, inputVersion: 1 }).steps, [{
    step: 'draft', path: 'notes/draft.md', ref: null, status: 'pending', summary: null, issues: [],
  }]);
  assert.throws(() => archive.submit({ ...target, opId: start.opId, expectedVersion: 1, text: 'collision' }),
    { code: 'OP_CONFLICT' });
  assert.throws(() => flow.beginArtifactRun({ ...valid, opId: 'stale' }), { code: 'VERSION_CONFLICT' });
  assert.throws(() => flow.beginArtifactRun({ ...valid, text: 'different call' }), { code: 'OP_CONFLICT' });

  const revision = { ...valid, opId: 'revise', expectedVersion: 1, text: 'Second revision' };
  assert.throws(() => flow.beginArtifactRun({ ...revision, outputs: start.outputs }), { code: 'ARTIFACT_PATH_UNSAFE' });
  assert.equal(archive.run(target.workspace, target.run).input_version, 1);
  assert.ok(flow.artifactStatus({ ...target, inputVersion: 1 }).steps.length);
  const second = flow.beginArtifactRun(revision);
  assert.equal(second.inputVersion, 2);
  assert.deepEqual(flow.beginArtifactRun(valid), begun);
  const history = archive.lookup({ ...target, afterSeq: 0, limit: 20 }).entries;
  assert.deepEqual(history.map(entry => entry.ref), [begun.inputRef, second.inputRef]);
});

test('guarded replacement requires a blocking criterion and stops at the per-step repair limit', async t => {
  const { archive, flow, root } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [
    { step: 'a', path: 'a.md', repair: { limit: 1, criteria: [{ id: 'must-exact', description: 'Use the exact label required by the task' }] } },
    { step: 'b', path: 'b.md' },
  ] });
  const original = { ...current, opId: 'initial-a', step: 'a', text: 'Draft\r\n旧值\r\n' };
  const a = flow.stageArtifact(original);
  const b = flow.stageArtifact({ ...current, opId: 'initial-b', step: 'b', text: 'Sibling\n' });
  const reject = (ref, criterion) => ({ ref, decision: 'rejected', reason: 'The required label does not match.',
    ...(criterion === undefined ? {} : { criterion }) });
  const review = (opId, reviews) => flow.reviewArtifacts({ ...current, opId, reviews });
  const patch = { ...current, opId: 'repair-a', baseRef: a.ref, sha256: a.sha256, edits: [{ before: '旧值', after: '新值' }] };

  assert.throws(() => flow.patchArtifact(patch), { code: 'ARTIFACT_REPAIR_NOT_REQUIRED' });
  assert.throws(() => flow.stageArtifact({ ...original, opId: 'rewrite-a', text: 'Polished' }), { code: 'ARTIFACT_REPAIR_NOT_REQUIRED' });
  assert.throws(() => review('no-criterion', [reject(a.ref)]), { code: 'ARTIFACT_REPAIR_CRITERION' });
  assert.throws(() => review('advice', [accepted(b.ref), reject(a.ref, 'polish')]), { code: 'ARTIFACT_REPAIR_CRITERION' });
  assert.deepEqual(flow.artifactStatus(current).steps.map(step => step.status), ['staged', 'staged']);
  review('sibling', [{ ...accepted(b.ref), reason: 'Meets requirements. Optional readability suggestion only.' }]);
  const refused = review('blocking', [reject(a.ref, 'must-exact')]);
  assert.deepEqual(refused.reviews[0], { step: 'a', ref: a.ref, decision: 'rejected', criterion: 'must-exact',
    repair: { limit: 1, used: 0, remaining: 1 } });
  assert.deepEqual(review('blocking', [reject(a.ref, 'must-exact')]), refused);
  assert.throws(() => flow.stageArtifact({ ...original, opId: 'same-bytes' }), { code: 'ARTIFACT_REPAIR_UNCHANGED' });

  const revised = flow.patchArtifact(patch);
  assert.deepEqual(flow.patchArtifact(patch), revised);
  assert.equal(archive.read({ ...scope, ref: a.ref, start: 0, bytes: 4096 }).text, original.text);
  assert.equal(archive.read({ ...scope, ref: revised.ref, start: 0, bytes: 4096 }).text, 'Draft\r\n新值\r\n');
  assert.throws(() => review('stale', [reject(a.ref, 'must-exact')]), { code: 'INVALID_TARGET' });
  const exhausted = review('remaining-defect', [reject(revised.ref, 'must-exact')]);
  assert.equal(exhausted.reviews[0].repair.remaining, 0);
  const state = flow.artifactStatus(current);
  assert.equal(state.steps[0].status, 'rejected');
  assert.equal(state.steps[0].criterion, 'must-exact');
  assert.deepEqual(state.steps[0].repair, { limit: 1, used: 1, remaining: 0, criteria: ['must-exact'] });
  assert.equal(state.steps[1].status, 'approved');
  assert.equal(state.steps[1].ref, b.ref);
  assert.throws(() => flow.stageArtifact({ ...original, opId: 'repair-over-limit', text: 'Second attempt' }),
    { code: 'ARTIFACT_REPAIR_LIMIT' });
  assert.throws(() => flow.finalizeArtifacts({ ...current, opId: 'publish', reviews: [] }), { code: 'ARTIFACT_NOT_APPROVED' });
  await assert.rejects(readFile(join(root, 'b.md')), { code: 'ENOENT' });
  const history = archive.lookup({ ...scope, step: 'a', afterSeq: 0, limit: 20 }).entries;
  assert.deepEqual(history.filter(entry => entry.kind === 'review').map(entry => entry.summary), ['must-exact', 'must-exact']);
});

test('current host issues authorize structural repair and input revision resets the step budget', async t => {
  const { flow } = await fixture(t);
  const policy = { checks: { headings: ['Result'] }, repair: { limit: 1, criteria: [] } };
  const outputs = [{ ...policy, step: 'a', path: 'a.md' }, { ...policy, step: 'b', path: 'b.md' }];
  flow.planArtifacts({ ...current, opId: 'plan', outputs });
  const stage = (inputVersion, step, opId, text) => flow.stageArtifact({ ...scope, inputVersion, step, opId, text });
  const a = stage(1, 'a', 'initial-a', 'Missing required heading');
  const b = stage(1, 'b', 'initial-b', 'Missing required heading');
  assert.equal(a.status, 'invalid');
  const rejection = { ref: b.ref, decision: 'rejected', reason: 'A visible section is required.' };
  assert.throws(() => flow.reviewArtifacts({ ...current, opId: 'wrong-issue', reviews: [{
    ...rejection, criterion: 'invalid_text',
  }] }), { code: 'ARTIFACT_REPAIR_CRITERION' });
  const notice = flow.reviewArtifacts({ ...current, opId: 'real-issue', reviews: [{ ...rejection, criterion: 'missing_heading' }] });
  assert.equal(notice.reviews[0].criterion, 'missing_heading');
  const aFixed = stage(1, 'a', 'fix-a', '## Result\nA\n');
  const bFixed = stage(1, 'b', 'fix-b', '## Result\nB\n');
  assert.equal(aFixed.status, 'staged');
  const result = flow.finalizeArtifacts({ ...current, opId: 'publish', reviews: [accepted(aFixed.ref), accepted(bFixed.ref)] });
  assert.equal(result.status, 'delivered');

  const next = flow.beginArtifactRun({ ...scope, opId: 'new-input', expectedVersion: 1, text: 'New required documents.', outputs });
  assert.equal(next.inputVersion, 2);
  assert.throws(() => stage(1, 'a', 'old-repair', '## Result\nOld\n'), { code: 'STALE_INPUT' });
  stage(2, 'a', 'initial-a-v2', 'Missing required heading');
  const state = flow.artifactStatus({ ...scope, inputVersion: 2 });
  assert.equal(state.steps[0].repair.remaining, 1);
  assert.equal(stage(2, 'a', 'fix-a-v2', '## Result\nNew A\n').status, 'staged');
});

test('evidence-required criteria reject only with an immutable host failure for that exact current snapshot', async t => {
  const { archive, flow } = await fixture(t);
  const requirement = { id: 'contract', description: 'Match the declared result contract', requiresEvidence: true };
  const outputs = ['a', 'b'].map(step => ({ step, path: step + '.md', repair: { limit: 2, criteria: [requirement] } }));
  invoke(archive, findTool('leanlink_plan_artifacts'), { ...current, opId: 'plan', outputs });
  assert.equal(findTool('leanlink_record_artifact_failure'), undefined);
  const stage = (step, opId, text) => flow.stageArtifact({ ...current, step, opId, text });
  const a = stage('a', 'stage-a', 'Old A\n');
  const b = stage('b', 'stage-b', 'Current B\n');
  const refFailure = { ...current, ref: a.ref, criterion: requirement.id, diagnostic: 'Validator expected 7, received 2.' };
  const reject = (opId, ref) => invoke(archive, findTool('leanlink_review_artifacts'), { ...current, opId,
    reviews: [{ ref, decision: 'rejected', reason: 'Declared output value was incorrect.', criterion: requirement.id }] });
  assert.deepEqual(flow.artifactStatus(current).steps[0].repair.evidenceRequired, [requirement.id]);
  assert.throws(() => reject('no-evidence', a.ref), { code: 'ARTIFACT_REPAIR_EVIDENCE' });
  assert.throws(() => flow.recordArtifactFailure({ ...refFailure, workspace: 'wrong-scope' }), { code: 'SCOPE_MISMATCH' });
  assert.throws(() => flow.recordArtifactFailure({ ...refFailure, run: 'wrong-run' }), { code: 'NOT_FOUND' });
  assert.throws(() => flow.recordArtifactFailure({ ...refFailure, criterion: 'undeclared' }), { code: 'ARTIFACT_REPAIR_CRITERION' });
  assert.throws(() => flow.recordArtifactFailure({ ...refFailure, diagnostic: '过'.repeat(321) }), { code: 'INVALID_ARGUMENT' });
  const recorded = flow.recordArtifactFailure(refFailure);
  assert.deepEqual(recorded, { step: 'a', ref: a.ref, criterion: requirement.id, sha256: a.sha256, status: 'recorded' });
  assert.deepEqual(flow.recordArtifactFailure(refFailure), recorded);
  assert.throws(() => flow.recordArtifactPass({ ...refFailure, sha256: a.sha256 }), { code: 'ARTIFACT_HOST_FAILURE' });
  assert.throws(() => flow.finalizeArtifacts({ ...current, opId: 'bad', reviews: [accepted(b.ref), accepted(a.ref)] }),
    { code: 'ARTIFACT_HOST_FAILURE' });
  assert.deepEqual(flow.artifactStatus(current).steps.map(s => s.status), ['invalid', 'staged']);
  assert.throws(() => flow.recordArtifactFailure({ ...refFailure, diagnostic: 'Different observation.' }),
    { code: 'ARTIFACT_REPAIR_EVIDENCE_CONFLICT' });
  assert.throws(() => reject('other-artifact', b.ref), { code: 'ARTIFACT_REPAIR_EVIDENCE' });

  const review = reject('no-evidence', a.ref);
  assert.equal(review.reviews[0].decision, 'rejected');
  assert.equal(review.reviews[0].repair.remaining, 2);
  assert.deepEqual(reject('no-evidence', a.ref), review);
  const replacement = stage('a', 'replacement', 'New A\n');
  assert.notEqual(replacement.sha256, a.sha256);
  assert.throws(() => flow.recordArtifactFailure(refFailure), { code: 'INVALID_TARGET' });
  assert.throws(() => reject('stale-evidence', replacement.ref), { code: 'ARTIFACT_REPAIR_EVIDENCE' });
  assert.equal(archive.read({ ...scope, ref: a.ref, start: 0, bytes: 1024 }).text, 'Old A\n');

  const pass = { ...current, ref: replacement.ref, sha256: replacement.sha256, criterion: requirement.id };
  assert.equal(findTool('leanlink_record_artifact_pass'), undefined);
  assert.throws(() => flow.reviewArtifacts({ ...current, opId: 'pass', reviews: [accepted(replacement.ref)] }),
    { code: 'ARTIFACT_RETEST_REQUIRED' });
  assert.throws(() => flow.recordArtifactPass({ ...pass, sha256: a.sha256 }), { code: 'INVALID_TARGET' });
  assert.throws(() => flow.recordArtifactPass({ ...pass, criterion: 'other' }), { code: 'ARTIFACT_REPAIR_CRITERION' });
  assert.deepEqual(flow.recordArtifactPass(pass), flow.recordArtifactPass(pass));
  const result = flow.finalizeArtifacts({ ...current, opId: 'publish', reviews: [accepted(replacement.ref), accepted(b.ref)] });
  assert.equal(result.status, 'delivered');
  assert.deepEqual(result.receipts.map(receipt => receipt.sha256), [replacement.sha256, b.sha256]);
  flow.beginArtifactRun({ ...scope, expectedVersion: 1, opId: 'advance', text: 'Next task version', outputs });
  assert.throws(() => flow.recordArtifactFailure({ ...refFailure, ref: replacement.ref }), { code: 'STALE_INPUT' });
});

test('late host failure blocks both publication paths, including approved results, and permits bounded repair', async t => {
  const { flow, root, home } = await fixture(t);
  const repair = { limit: 1, criteria: [{ id: 'sum', description: 'Sum must equal 42', requiresEvidence: true }] };
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [{ step: 's', path: 'sum.txt', repair }] });
  const stage = (opId, text) => flow.stageArtifact({ ...current, step: 's', opId, text });
  const bad = stage('candidate', '43');
  const record = evidence => {
    const host = new Archive(home, scope.workspace, root);
    try { return host.artifacts.recordArtifactFailure(evidence); } finally { host.close(); }
  };
  const failure = { ...current, ref: bad.ref, criterion: 'sum', diagnostic: 'expected 42, got 43' };
  assert.throws(() => record({ ...failure, diagnostic: '\u0085\u200d' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => flow.reviewArtifacts({ ...current, opId: 'approve', reviews: [{ ...accepted(bad.ref), reason: '\u200b' }] }),
    { code: 'INVALID_ARGUMENT' });
  flow.reviewArtifacts({ ...current, opId: 'approve', reviews: [accepted(bad.ref)] });
  record(failure);
  assert.deepEqual(flow.artifactStatus(current).steps[0].failures, [{ criterion: 'sum', diagnostic: failure.diagnostic }]);
  assert.throws(() => flow.deliverArtifacts({ ...current, opId: 'deliver' }), { code: 'ARTIFACT_HOST_FAILURE' });
  assert.throws(() => flow.finalizeArtifacts({ ...current, opId: 'finish', reviews: [] }), { code: 'ARTIFACT_HOST_FAILURE' });
  await assert.rejects(readFile(join(root, 'sum.txt')), { code: 'ENOENT' });
  const fixed = stage('fix', '42');
  assert.equal(flow.artifactStatus(current).steps[0].status, 'awaiting_retest');
  flow.recordArtifactPass({ ...current, ref: fixed.ref, criterion: 'sum', sha256: fixed.sha256 });
  flow.finalizeArtifacts({ ...current, opId: 'finish', reviews: [accepted(fixed.ref)] });
  assert.equal(await readFile(join(root, 'sum.txt'), 'utf8'), '42');
});

test('truncated whole review tracks holes across restarts and zero-byte UTF-8 pages, while focused review stays bounded', async t => {
  const { flow, home, root } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [{ step: 's', path: 'sum.txt' }] });
  const { ref } = flow.stageArtifact({ ...current, opId: 'initial', step: 's', text: '🍏123456' });
  const call = { ...current, opId: 'publish', reviews: [accepted(ref)] };
  const first = flow.reviewBundle({ ...current, maxBytes: 1 });
  assert.equal(first.evidenceBytes, 0);
  assert.equal(first.items[0].range.minBytes, 4);
  assert.deepEqual(first.steps[0].unread, { start: 0, bytes: 10 });
  const reopened = new Archive(home, scope.workspace, root);
  try {
    reopened.read({ ...scope, ref, start: 7, bytes: 3 });
    reopened.read({ ...scope, ref, start: 0, bytes: 4 });
    reopened.read({ ...scope, ref, start: 0, bytes: 5 });
    assert.deepEqual(reopened.artifacts.artifactStatus(current).steps[0].unread, { start: 5, bytes: 2 });
    assert.throws(() => reopened.artifacts.finalizeArtifacts(call), { code: 'ARTIFACT_REVIEW_INCOMPLETE' });
    const filled = flow.reviewBundle({ ...current, selections: [{ ref, range: { start: 5, bytes: 2 } }], maxBytes: 2 });
    assert.equal(filled.steps[0].unread, undefined);
  } finally { reopened.close(); }
  const next = flow.stageArtifact({ ...current, opId: 'repair', step: 's', text: 'result=42' });
  const focused = flow.reviewBundle({ ...current, selections: [{ ref: next.ref, range: { start: 7, bytes: 2 } }], maxBytes: 2 });
  assert.equal(focused.items[0].range.text, '42');
  assert.equal(flow.finalizeArtifacts({ ...call, reviews: [accepted(next.ref)] }).status, 'delivered');
});

test('new publication requests detect edits and missing files while identical retries replay historical receipts', async t => {
  const { flow, root } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [{ step: 's', path: 'note.txt' }] });
  const { ref } = flow.stageArtifact({ ...current, opId: 'initial', step: 's', text: 'original' });
  const call = { ...current, opId: 'publish', reviews: [accepted(ref)] };
  const receipt = flow.finalizeArtifacts(call);
  const path = join(root, 'note.txt');
  assert.deepEqual(flow.artifactStatus(current).live, { matches: true, changedSteps: [] });
  await writeFile(path, 'external');
  assert.deepEqual(flow.artifactStatus(current).live, { matches: false, changedSteps: ['s'] });
  assert.deepEqual(flow.finalizeArtifacts(call), receipt);
  const fresh = { ...current, opId: 'fresh' };
  assert.throws(() => flow.deliverArtifacts(fresh), { code: 'ARTIFACT_DRIFT' });
  assert.throws(() => flow.finalizeArtifacts({ ...fresh, reviews: [] }), { code: 'ARTIFACT_DRIFT' });
  assert.equal(await readFile(path, 'utf8'), 'external');
  await rm(path);
  assert.throws(() => flow.deliverArtifacts(fresh), { code: 'ARTIFACT_DRIFT' });
  await writeFile(path, 'original');
  assert.deepEqual(flow.deliverArtifacts(fresh).receipts, receipt.receipts);
});

test('a full replacement of an approved output must name the current ref and undergo a new review', async t => {
  const { archive, flow } = await fixture(t);
  flow.planArtifacts({ ...current, opId: 'plan', outputs: [{ step: 's', path: 'doc.txt' }] });
  const stage = extra => invoke(archive, findTool('leanlink_stage_artifact'), { ...current, step: 's', ...extra });
  const a = stage({ opId: 'a', text: 'a' });
  const b = stage({ opId: 'b', text: 'b', baseRef: a.ref });
  flow.reviewArtifacts({ ...current, opId: 'approve', reviews: [accepted(b.ref)] });
  const replace = { opId: 'c', text: 'c' };
  assert.throws(() => stage(replace), { code: 'ARTIFACT_BASE_REQUIRED' });
  assert.throws(() => stage({ ...replace, baseRef: a.ref }), { code: 'ARTIFACT_STAGE_STALE' });
  assert.equal(flow.artifactStatus(current).steps[0].status, 'approved');
  const c = stage({ ...replace, baseRef: b.ref });
  assert.deepEqual(stage({ ...replace, baseRef: b.ref }), c);
  assert.throws(() => flow.deliverArtifacts({ ...current, opId: 'deliver' }), { code: 'ARTIFACT_NOT_APPROVED' });
});
