import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyArtifactPatch, ArtifactPatchError, ARTIFACT_PATCH_MAX_EDITS, ARTIFACT_PATCH_MAX_FIELD_BYTES } from './artifact-patch.mjs';

test('applies disjoint edits against the same original regardless of request order', () => {
  assert.equal(applyArtifactPatch('A then B', [{ before: 'B', after: 'C' }, { before: 'A', after: 'B' }]), 'B then C');
  assert.equal(applyArtifactPatch('old/new', [{ before: 'old/', after: '' }]), 'new');
  assert.equal(applyArtifactPatch('abc', [{ before: 'a', after: 'x' }, { before: 'bc', after: 'yz' }]), 'xyz');
  assert.throws(() => applyArtifactPatch('A', [{ before: 'A', after: 'B' }, { before: 'B', after: 'C' }]),
    { code: 'ARTIFACT_PATCH_NOT_FOUND', details: { edit: 1 } });
});

test('preserves original UTF-8 bytes outside the exact replacements', () => {
  const original = '\uFEFF标题\r\n\r\n旧值 🧪\n分隔 e\u0301 与 é\r\n末行\n';
  const expected = '\uFEFF标题\r\n\r\n新值 🧪\n分隔 e\u0301 与 字\r\n末行\n';
  const output = applyArtifactPatch(original, [{ before: 'é', after: '字' }, { before: '旧值', after: '新值' }]);
  assert.deepEqual(Buffer.from(output), Buffer.from(expected));
  assert.throws(() => applyArtifactPatch('A\r\nB', [{ before: 'A\nB', after: 'C' }]),
    { code: 'ARTIFACT_PATCH_NOT_FOUND' });
});

test('rejects repeated anchors including overlapping occurrences, overlapping edits, and no-ops', () => {
  assert.throws(() => applyArtifactPatch('aaaa', [{ before: 'aaa', after: 'Z' }]),
    { code: 'ARTIFACT_PATCH_AMBIGUOUS', details: { edit: 0 } });
  assert.throws(() => applyArtifactPatch('AB AB', [{ before: 'AB', after: 'Z' }]),
    { code: 'ARTIFACT_PATCH_AMBIGUOUS' });
  assert.throws(() => applyArtifactPatch('abc', [{ before: 'bc', after: 'Y' }, { before: 'ab', after: 'Z' }]),
    { code: 'ARTIFACT_PATCH_OVERLAP', details: { edit: 0, conflictingEdit: 1 } });
  assert.throws(() => applyArtifactPatch('abcd', [{ before: 'ab', after: 'Y' }, { before: 'ab', after: 'Z' }]),
    { code: 'ARTIFACT_PATCH_OVERLAP' });
  assert.throws(() => applyArtifactPatch('abc', [{ before: 'a', after: 'a' }]),
    { code: 'ARTIFACT_PATCH_NOOP', details: { edit: 0 } });
  assert.throws(() => applyArtifactPatch('abc', [{ before: 'a', after: 'ab' }, { before: 'bc', after: 'c' }]),
    { code: 'ARTIFACT_PATCH_NOOP' });
});

test('rejects bad shape, stale anchors and malformed Unicode without including input in errors', () => {
  const invalidUnicode = String.fromCharCode(0xd800);
  const edits = [{ before: 'old', after: 'new' }];
  assert.throws(() => applyArtifactPatch(invalidUnicode, edits), { code: 'INVALID_ARGUMENT', details: { field: 'text' } });
  assert.throws(() => applyArtifactPatch('old', [{ before: 'old', after: invalidUnicode }]),
    { code: 'INVALID_ARGUMENT', details: { edit: 0, field: 'after' } });
  assert.throws(() => applyArtifactPatch('old', [{ before: invalidUnicode, after: 'new' }]),
    { code: 'INVALID_ARGUMENT', details: { edit: 0, field: 'before' } });
  assert.throws(() => applyArtifactPatch('old', [{ before: '', after: 'prefix' }]), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => applyArtifactPatch('old', [{ before: 'old', after: 'new', extra: true }]), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => applyArtifactPatch('old', []), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => applyArtifactPatch('old', Array(ARTIFACT_PATCH_MAX_EDITS + 1).fill(edits[0])),
    { code: 'INVALID_ARGUMENT' });
  assert.throws(() => applyArtifactPatch('old', Array(1)), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => applyArtifactPatch('new', [{ before: 'sensitive-text', after: 'replacement-text' }]), error => {
    assert.ok(error instanceof ArtifactPatchError);
    assert.equal(error.code, 'ARTIFACT_PATCH_NOT_FOUND');
    assert.equal(JSON.stringify({ message: error.message, details: error.details }).includes('sensitive-text'), false);
    return true;
  });
});

test('bounds fields and final artifact by UTF-8 bytes rather than code units', () => {
  const max = ARTIFACT_PATCH_MAX_FIELD_BYTES;
  const atLimit = '中'.repeat(Math.floor(max / 3)) + 'a';
  assert.equal(Buffer.byteLength(atLimit), max);
  assert.equal(applyArtifactPatch('x', [{ before: 'x', after: atLimit }]), atLimit);
  assert.equal(applyArtifactPatch(atLimit, [{ before: atLimit, after: 'x' }]), 'x');
  assert.throws(() => applyArtifactPatch('x', [{ before: 'x', after: atLimit + 'é' }]),
    { code: 'ARTIFACT_LIMIT', details: { edit: 0, field: 'after', limitBytes: max } });
  const maxArtifact = 1024 * 1024;
  const text = 'A' + 'x'.repeat(maxArtifact - 3) + 'YZ';
  assert.throws(() => applyArtifactPatch(text, [{ before: 'A', after: 'AB' }]),
    { code: 'ARTIFACT_LIMIT', details: { limitBytes: maxArtifact } });
  assert.throws(() => applyArtifactPatch(text + 'a', [{ before: 'A', after: '' }]),
    { code: 'ARTIFACT_LIMIT', details: { field: 'text', limitBytes: maxArtifact } });
  const result = applyArtifactPatch(text, [{ before: 'A', after: 'AB' }, { before: 'YZ', after: 'Y' }]);
  assert.equal(Buffer.byteLength(result), maxArtifact);
  assert.ok(result.startsWith('AB') && result.endsWith('Y'));
});
