import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { includeObservedReviewInputs } from '../src/app/artifact-review-input.ts';

function artifact(path, content, overrides = {}) {
  return { path, content, exists: true, next_offset: null, bytes: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'), ...overrides };
}

function review(reads, submitted, inputVersion = 'current') {
  const observed = reads.map((_, i) => ({ tool: 'artifact_read', resultSeq: i + 1, ref: 'obs:' + i }));
  const history = reads.map((read, i) => ({ type: 'tool/result', seq: i + 1,
    data: { message: { isError: false, content: [{ type: 'text', text: JSON.stringify(read) }] } } }));
  const report = { assignmentId: 'work', reviewContext: { inputVersion: 'current',
    workerEvidence: { inputVersion, observed },
    readyEvidence: { assignmentId: 'work', inputVersion: 'current',
      data: { verificationScope: 'local_workspace_integrity', inputs: submitted } },
  } };
  return { report, history, observed };
}

test('keeps exact complete input and its reference, ignoring changed, partial and undeclared reads', () => {
  const current = artifact('input/rules.txt', '现行内容\r\n');
  const stale = artifact('input/changed.txt', 'prior revision');
  const partial = artifact('input/paged.txt', 'first page', { next_offset: 10 });
  const undeclared = artifact('draft.txt', 'unapproved input');
  const { report, history, observed } = review([current, stale, partial, undeclared, current],
    [current, artifact(stale.path, 'new revision'), partial, undeclared]);
  includeObservedReviewInputs(report, history, [current.path, stale.path, partial.path]);
  assert.deepEqual(observed.map(row => row.inputFile), [
    { path: current.path, content: current.content }, undefined, undefined, undefined, undefined,
  ]);
  assert.equal(observed[0].ref, 'obs:0');
  assert.match(report.reviewContext.reviewHint, /complete declared source/);
});

test('caps the added context and refuses a previous input version', () => {
  const small = artifact('input/rules.txt', 'current');
  const bigger = artifact('input/big.txt', 'x'.repeat(1024));
  const version = review([small], [small], 'previous');
  includeObservedReviewInputs(version.report, version.history, [small.path]);
  assert.equal(version.observed[0].inputFile, undefined);
  const { report, history, observed } = review([small, bigger], [small, bigger]);
  includeObservedReviewInputs(report, history, [small.path, bigger.path]);
  assert.equal(observed[0].inputFile.content, small.content);
  assert.equal(observed[1].inputFile, undefined);
});
