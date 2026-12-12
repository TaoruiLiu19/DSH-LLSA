import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Archive, ToolError } from '../leanlink/store.mjs';
import { artifactDecisionSchema, completeArtifactDecision } from './artifact-decision.mjs';

const workspace = 'task', run = 'artifacts';
const review = ref => ({ ref, reason: 'Checked purpose and evidence for this exact version.' });
const acceptance = (...refs) => ({ status: 'accepted', reviews: refs.map(review) });

async function makeRun(t) {
  const folder = await mkdtemp(join(tmpdir(), 'leanlink-terminal-decision-'));
  const root = join(folder, 'output');
  await mkdir(root);
  const archive = new Archive(join(folder, 'archive'), workspace, root);
  t.after(async () => {
    archive.close();
    await rm(folder, { recursive: true, force: true });
  });
  const outputs = [{ step: 'a', path: 'a.md' }, { step: 'b', path: 'b.md' }];
  const b = join(root, 'b.md');
  await writeFile(b, 'Original B');
  const { inputVersion } = archive.artifacts.beginArtifactRun({
    workspace, run, expectedVersion: 0, text: 'Prepare two reviewed files.', opId: 'begin', outputs,
  });
  const args = { archive, workspace, run, inputVersion, opId: 'host-decision' };
  const stage = step => archive.artifacts.stageArtifact({
    workspace, run, inputVersion, step, opId: 'stage-' + step, text: `Body ${step}\n`,
  });
  return { archive, args, a: join(root, 'a.md'), b, outputs, first: stage('a'), second: stage('b') };
}

test('rejects malformed or duplicate final decisions and never publishes incomplete decisions', async t => {
  const { a, args, first, second, archive } = await makeRun(t);
  assert.deepEqual(artifactDecisionSchema.required, ['status', 'reviews']);
  assert.equal(artifactDecisionSchema.additionalProperties, false);
  assert.equal(artifactDecisionSchema.properties.reviews.items.additionalProperties, false);

  for (const decision of [
    null,
    'Deliver everything',
    { status: 'accepted' },
    { ...acceptance(first.ref, second.ref), workspace: 'untrusted' },
    { status: 'delivered', reviews: [] },
    { status: 'accepted', reviews: [{ ...review(first.ref), decision: 'accepted' }] },
    { status: 'accepted', reviews: [{ ...review(first.ref), reason: ' \t ' }] },
    { status: 'accepted', reviews: [{ ...review(first.ref), reason: '字'.repeat(321) }] },
    acceptance(first.ref, first.ref),
    acceptance(first.ref + '\n', second.ref),
    acceptance('not-a-ref'),
  ]) {
    const result = completeArtifactDecision({ ...args, decision });
    assert.equal(result.status, 'invalid');
    assert.equal(result.error.code, 'INVALID_ARTIFACT_DECISION');
  }
  const incomplete = completeArtifactDecision({ ...args, decision: { status: 'incomplete', reviews: [review(first.ref)] } });
  assert.deepEqual(incomplete, { inputVersion: 1, status: 'incomplete' });
  assert.deepEqual(archive.artifacts.artifactStatus(args).steps.map(step => step.status), ['staged', 'staged']);
  await assert.rejects(readFile(a), { code: 'ENOENT' });
});

test('requires trusted scope and the current approved version and returns actual filesystem receipts', async t => {
  const { archive, args, first, second, a, b, outputs } = await makeRun(t);
  const decision = acceptance(first.ref, second.ref);
  const wrongScope = completeArtifactDecision({ ...args, workspace: 'unexpected', decision });
  assert.equal(wrongScope.status, 'blocked');
  assert.equal(wrongScope.error.code, 'SCOPE_MISMATCH');
  const empty = completeArtifactDecision({ ...args, opId: 'empty-decision', decision: acceptance() });
  assert.equal(empty.status, 'blocked');
  assert.equal(empty.error.code, 'ARTIFACT_NOT_APPROVED');

  const result = completeArtifactDecision({ ...args, decision });
  assert.equal(result.status, 'delivered');
  assert.deepEqual(result.receipts.map(receipt => receipt.sha256), [first.sha256, second.sha256]);
  assert.equal(await readFile(a, 'utf8'), 'Body a\n');
  assert.equal(await readFile(b, 'utf8'), 'Body b\n');
  assert.deepEqual(completeArtifactDecision({ ...args, decision }), result);
  archive.artifacts.beginArtifactRun({ workspace, run, expectedVersion: 1, text: 'Revise files', opId: 'advance', outputs });
  const stale = completeArtifactDecision({ ...args, opId: 'stale-operation', decision });
  assert.equal(stale.status, 'blocked');
  assert.equal(stale.error.code, 'STALE_INPUT');
  assert.deepEqual(completeArtifactDecision({ ...args, decision }), result);
});

test('preserves preflight conflicts and resumes partial publication without treating it as delivered', async t => {
  const { archive, args, first, second, a, b } = await makeRun(t);
  const decision = acceptance(first.ref, second.ref);
  await writeFile(b, 'Externally changed B');
  const conflict = completeArtifactDecision({ ...args, decision });
  assert.equal(conflict.status, 'blocked');
  assert.equal(conflict.error.code, 'ARTIFACT_CONFLICT');
  assert.equal(conflict.error.step, 'b');
  assert.deepEqual(archive.artifacts.artifactStatus(args).steps.map(step => step.status), ['staged', 'staged']);
  await assert.rejects(readFile(a), { code: 'ENOENT' });

  // Simulate interruption immediately after recording the review and publication intent.
  await writeFile(b, 'Original B');
  const publish = archive.artifacts.deliverArtifacts.bind(archive.artifacts);
  archive.artifacts.deliverArtifacts = () => { throw new ToolError('ARCHIVE_BUSY', 'Retry with the same opId'); };
  const pending = completeArtifactDecision({ ...args, decision });
  assert.equal(pending.status, 'blocked');
  assert.equal(pending.error.code, 'ARCHIVE_BUSY');
  archive.artifacts.deliverArtifacts = publish;

  await writeFile(a, 'Body a\n');
  await writeFile(b, 'External edit during interruption');
  const partial = completeArtifactDecision({ ...args, decision });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.error.code, 'ARTIFACT_CONFLICT');
  assert.deepEqual(partial.receipts.map(receipt => receipt.sha256), [first.sha256]);
  assert.equal(await readFile(b, 'utf8'), 'External edit during interruption');
  await writeFile(b, 'Original B');
  const delivered = completeArtifactDecision({ ...args, decision });
  assert.equal(delivered.status, 'delivered');
  assert.deepEqual(delivered.receipts.map(receipt => receipt.sha256), [first.sha256, second.sha256]);
  assert.deepEqual(completeArtifactDecision({ ...args, decision }), delivered);
});

test('an accepted decision cannot publish while no artifact scope is configured', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'leanlink-terminal-unscoped-'));
  const archive = new Archive(folder, workspace);
  t.after(async () => {
    archive.close();
    await rm(folder, { recursive: true, force: true });
  });
  const blocked = completeArtifactDecision({ archive, workspace, run, inputVersion: 1, opId: 'host-decision', decision: acceptance() });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.error.code, 'ARTIFACT_SCOPE_REQUIRED');
  assert.equal(archive.run(workspace, run), undefined);
});
