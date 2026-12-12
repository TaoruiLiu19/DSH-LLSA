import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Archive, MAX_TEXT_BYTES } from './store.mjs';
import { findTool, invoke } from './tools.mjs';

const scope = { workspace: 'test', run: 'one' };
const digest = value => createHash('sha256').update(value).digest('hex');
const edit = (before, after) => ({ before, after });
const patch = { opId: 'change', expectedVersion: 1, patches: [edit('A', 'B')] };

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'llsa-input-'));
  const archive = new Archive(home);
  const other = new Archive(home);
  t.after(() => {
    other.close();
    archive.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const client = db => (name, args = {}) => invoke(db, findTool('leanlink_' + name), { ...scope, ...args });
  return { archive, call: client(archive), retry: client(other) };
}

test('patches produce one exact new input, inherit the plan and preserve both forms of replay', t => {
  const { archive, call, retry } = fixture(t);
  const start = { opId: 'open', expectedVersion: 0, text: '\uFEFF🧪 A B\r\ne\u0301 é!\n', steps: ['check'] };
  const original = call('submit', start);
  const legacy = digest(JSON.stringify(['submit', { ...scope, ...start }]));
  assert.equal(archive.scopedRef(scope.workspace, scope.run, original.ref).fingerprint, legacy);
  call('review_results', { opId: 'review', inputVersion: 1, results: [
    { step: 'check', text: 'unrelated', decision: 'accepted', reason: 'verified' },
  ] });
  const request = { ...patch, patches: [edit('é', '$&'), edit('B', '新'), edit('A', 'B'), edit('!', '')] };
  const expected = '\uFEFF🧪 B 新\r\ne\u0301 $&\n';
  const saved = call('submit', request);
  assert.deepEqual(saved, { seq: 4, kind: 'input', inputVersion: 2, ref: saved.ref, bytes: Buffer.byteLength(expected) });
  assert.notEqual(saved.ref, original.ref);
  assert.equal(retry('read', { ref: original.ref }).text, start.text);
  const read = retry('read', { ref: saved.ref });
  assert.equal(read.text, expected);
  assert.equal(read.sha256, digest(expected));
  assert.equal(retry('lookup', { throughSeq: 3 }).coverage.complete, true);
  assert.deepEqual(retry('lookup').coverage.pending, start.steps);
  assert.throws(() => retry('submit', { ...patch, opId: 'late' }),
    { code: 'VERSION_CONFLICT', details: { inputVersion: 2 } });
  assert.throws(() => retry('submit', patch), { code: 'OP_CONFLICT' });
  assert.throws(() => retry('submit', { opId: patch.opId, expectedVersion: 1, text: expected }), { code: 'OP_CONFLICT' });
  call('submit', { opId: 'clear', expectedVersion: 2, patches: [edit('新', '旧')], steps: [] });
  assert.equal(retry('lookup').coverage, undefined);
  assert.deepEqual(retry('submit', start), original);
  assert.deepEqual(retry('submit', { ...request, patches: request.patches.map(({ before, after }) => ({ after, before })) }), saved);
  assert.equal(retry('lookup').throughSeq, 5);
});

test('requires full input first and accepts only 1-12 valid patches on the selected run', t => {
  const { call } = fixture(t);
  const schema = findTool('leanlink_submit').inputSchema;
  assert.deepEqual(schema.required, ['workspace', 'run', 'opId', 'expectedVersion']);
  assert.equal(schema.properties.patches.maxItems, 12);
  assert.throws(() => call('submit', { ...patch, expectedVersion: 0 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => call('lookup'), { code: 'NOT_FOUND' });
  const text = 'ABCDEFGHIJKL';
  call('submit', { opId: 'open', expectedVersion: 0, text });
  for (const args of [{ run: 'two' }, { workspace: 'other' }]) {
    assert.throws(() => call('submit', { ...patch, ...args }), { code: 'VERSION_CONFLICT' });
  }
  assert.throws(() => call('submit', { ...patch, text }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => call('submit', { opId: 'change', expectedVersion: 1 }), { code: 'INVALID_ARGUMENT' });
  for (const patches of [[], Array(13).fill(edit('A', 'B')), null, [null], [{ before: 'A' }], [edit('', 'A')],
    [edit('A', null)], [edit('A', '\ud800')], [edit('\ud800', 'X')], [{ ...edit('A', 'B'), extra: 1 }]]) {
    assert.throws(() => call('submit', { ...patch, patches }), { code: 'INVALID_ARGUMENT' });
  }
  const saved = call('submit', { ...patch, patches: Array.from(text, c => edit(c, c.toLowerCase())) });
  assert.equal(saved.seq, 2);
  assert.equal(call('read', { ref: saved.ref }).text, text.toLowerCase());
});

test('ambiguous, overlapping, missing, unchanged and blank edits roll back without exposing text', t => {
  const { call } = fixture(t);
  const text = 'ABC aaaa';
  call('submit', { opId: 'open', expectedVersion: 0, text });
  for (const [patches, code] of [
    [[edit('aaa', 'x')], 'INPUT_PATCH_AMBIGUOUS'],
    [[edit('BC', 'x'), edit('AB', 'y')], 'INPUT_PATCH_OVERLAP'],
    [[edit('A', 'private'), edit('private', 'C')], 'INPUT_PATCH_NOT_FOUND'],
    [[edit('A', 'A'), edit('B', 'X')], 'INPUT_PATCH_NOOP'],
    [[edit('A', 'AB'), edit('BC', 'C')], 'INPUT_PATCH_NOOP'],
    [[edit(text, '\u200b\r\n')], 'INVALID_ARGUMENT'],
  ]) {
    assert.throws(() => call('submit', { ...patch, patches }), error => {
      assert.equal(error.code, code);
      assert.doesNotMatch(JSON.stringify([error.message, error.details]), /private|ABC aaaa/);
      return true;
    });
  }
  assert.equal(call('lookup').throughSeq, 1);
  assert.equal(call('submit', patch).seq, 2);
});

test('verifies digest, byte count and UTF-8 before deriving another version', t => {
  const { archive, call } = fixture(t);
  const open = { opId: 'open', expectedVersion: 0, text: 'ABC' };
  const original = call('submit', open);
  const corrupt = Buffer.from([65, 66, 255]);
  for (const [body, hash] of [[Buffer.from('ABD'), digest('ABC')],
    [Buffer.from('ABCD'), digest('ABCD')], [corrupt, digest(corrupt)]]) {
    archive.db.prepare('UPDATE entries SET body=?, digest=? WHERE ref=?').run(body, hash, original.ref);
    assert.throws(() => call('submit', patch), { code: 'ARCHIVE_INTEGRITY' });
    assert.deepEqual(call('submit', open), original);
    assert.equal(call('lookup').throughSeq, 1);
  }
});

test('bounds the final input by UTF-8 bytes across the entire patch batch', t => {
  const { call } = fixture(t);
  const middle = '中'.repeat((MAX_TEXT_BYTES - 4) / 3);
  call('submit', { opId: 'open', expectedVersion: 0, text: 'A' + middle + 'XYZ' });
  const grow = edit('A', '猫');
  assert.throws(() => call('submit', { ...patch, patches: [grow] }), { code: 'INVALID_ARGUMENT' });
  const saved = call('submit', { ...patch, patches: [grow, edit('XYZ', 'Z')] });
  assert.equal(saved.bytes, MAX_TEXT_BYTES);
  assert.equal(call('read', { ref: saved.ref }).sha256, digest('猫' + middle + 'Z'));
});
