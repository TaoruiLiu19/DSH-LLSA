import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Archive } from './store.mjs';

const scope = { workspace: 'offline', run: 'book' };

function fixture(t) {
  const home = mkdtempDisposableSync(join(tmpdir(), 'llsa-index-'));
  t.after(() => home.remove());
  return () => new Archive(home.path, scope.workspace);
}

test('opening a previous archive adds version indexes once without rewriting evidence or cursors', t => {
  const open = fixture(t);
  const previous = open();
  let historical, first, rows;
  const job = { ...scope, inputVersion: 1, opId: 'first',
    newRun: { text: '旧版 ¥10', steps: ['audit'] },
    results: [{ step: 'audit', text: '10', decision: 'rejected', reason: 'Missing tax' }] };
  try {
    // Recreate the older schema only in this test's private database.
    previous.db.exec('DROP INDEX IF EXISTS entries_inputs; DROP INDEX IF EXISTS entries_results;');
    first = previous.reviewResults(job);
    historical = previous.lookup(scope);
    previous.submit({ ...scope, expectedVersion: 1, opId: 'next', patches: [{before: '¥10', after: '¥12'}] });
    rows = previous.db.prepare('SELECT rowid,* FROM entries ORDER BY seq').all();
  } finally { previous.close(); }
  for (let i = 0; i < 2; ++i) {
    const a = open();
    try {
      assert.deepEqual(a.db.prepare('SELECT rowid,* FROM entries ORDER BY seq').all(), rows);
      const indexes = a.db.prepare("PRAGMA index_list('entries')").all();
      for (const name of ['entries_inputs', 'entries_results']) {
        assert.equal(indexes.find(idx => idx.name === name)?.partial, 1);
      }
      assert.deepEqual(a.reviewResults(job), first);
      assert.deepEqual(a.lookup({ ...scope, throughSeq: first.throughSeq }), historical);
      assert.deepEqual(a.lookup(scope).coverage, { complete: false, pending: ['audit'], rejected: [] });
      assert.equal(a.read({ ...scope, ref: first.inputRef, start: 0, bytes: 128 }).text, '旧版 ¥10');
      assert.equal(a.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { a.close(); }
  }
});

test('latest-result and input lookups keep the correct version and decision at each cutoff', t => {
  const a = fixture(t)();
  try {
    let previous = 'v0';
    for (let v = 1; v <= 12; ++v) {
      const text = 'v' + v;
      const entry = a.submit({ ...scope, expectedVersion: v - 1, opId: 'input-' + v,
        ...(v === 1 ? { text, steps: ['same'] } : { patches: [{ before: previous, after: text }] }) });
      previous = text;
      assert.equal(a.read({ ...scope, ref: entry.ref, start: 0, bytes: 128 }).text, text);
      const version = { ...scope, inputVersion: v };
      assert.equal(a.latestResult(version, 'same', entry.seq), undefined);
      for (const decision of ['rejected', 'accepted']) {
        const batch = a.reviewResults({ ...version, opId: decision + '-' + v,
          results: [{ step: 'same', text, decision, reason: 'checked' }] });
        const ref = batch.results[0].ref;
        assert.deepEqual({ ...a.latestResult(version, 'same', batch.throughSeq - 1) }, { ref, decision: null });
        assert.deepEqual({ ...a.latestResult(version, 'same', batch.throughSeq) }, { ref, decision });
      }
    }
    for (let v = 1; v <= 12; ++v) {
      assert.deepEqual(a.lookup({ ...scope, throughSeq: 5 * v - 2 }).coverage.rejected, ['same']);
      assert.equal(a.lookup({ ...scope, throughSeq: 5 * v }).coverage.complete, true);
    }
  } finally { a.close(); }
});
