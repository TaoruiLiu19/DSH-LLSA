import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Archive } from '../leanlink/store.mjs';
import { previewResume, quickReview, resumeQuick } from '../leanlink/quick.mjs';
import { listRecent, readRecent, formatRecent } from './history.mjs';
import { formatReceipt, interactive } from './review.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'll-history-'));
  const writer = new Archive(dir);
  const reader = new Archive(dir, 'quick');
  reader.db.exec('PRAGMA query_only=ON');
  t.after(() => {
    reader.close();
    writer.close();
    rmSync(dir, { recursive:true, force:true, maxRetries:3 });
  });
  return { writer, reader, dir };
}

const result = text => ({ text, threadId:'private-thread', turnId:'private-turn',
  usage:{ input_tokens:20, cached_input_tokens:3, output_tokens:8 } });
const ok = { decision:'accepted', reason:'private-reason' };
const solo = (a, run, workspace='quick') => quickReview(a, { workspace, run, text:'private-task' }, {
  review:async () => result(JSON.stringify({ final:'private-final-' + workspace + run,
    results:{ answer:{ ...ok, text:'private-response' } } }))
});
const pair = { workspace:'quick', run:'pair', text:'private-brief\n【a】\nA\n【b】\nB', pair:true };
const change = (a, run, receipt) => a.db.prepare("UPDATE quick_reviews SET receipt=? WHERE workspace='quick' AND run=?")
  .run(receipt && JSON.stringify(receipt), run);

test('an archive without Quick work stays empty and pinned scopes apply even before the first receipt', t => {
  const { reader } = fixture(t);
  const list = listRecent(reader);
  assert.deepEqual(list, []);
  assert.match(formatRecent(list), /暂无 Quick 复核工单/);
  assert.throws(() => readRecent(reader, 'quick', 'absent'), { code:'NOT_FOUND' });
  assert.equal(reader.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='quick_reviews'").get(), undefined);
  assert.throws(() => listRecent(reader, 'other'), { code:'SCOPE_MISMATCH' });
  assert.throws(() => readRecent(reader, 'other', 'absent'), { code:'SCOPE_MISMATCH' });
  for (const limit of [-1, 0, 1.5, '1', 51])
    assert.throws(() => listRecent(reader, 'quick', limit), { code:'INVALID_ARGUMENT' });
  assert.throws(() => readRecent(reader, 'quick', '../run'), { code:'INVALID_ARGUMENT' });
});

test('Quick filtering precedes the limit and the selected ID survives a concurrent reorder', async t => {
  const { writer, reader } = fixture(t);
  for (let i = 0; i < 11; i++) await solo(writer, 'r' + i);
  await solo(writer, 'r10', 'other');
  await solo(writer, 'other-only', 'other');
  writer.submit({ workspace:'quick', run:'generic', text:'other-private', opId:'seed', expectedVersion:0 });
  const rows = listRecent(reader);
  assert.equal(rows.length, 10);
  assert.deepEqual(listRecent(writer), rows);
  assert.deepEqual(listRecent(reader, 'quick', 2).map(r => r.run), ['r10', 'r9']);
  assert.doesNotMatch(JSON.stringify(rows) + formatRecent(rows), /private|other|generic|ticket|ll1:/);
  assert.throws(() => readRecent(reader, 'quick', 'other-only'), { code:'NOT_FOUND' });
  assert.throws(() => readRecent(reader, 'quick', 'generic'), { code:'NOT_FOUND' });
  assert.ok(rows[0].finishedAt);
  const view = formatRecent(rows);
  assert.match(view, /历史用量.*新增 0 次模型调用.*不产生新费用/);
  assert.match(view, /1  \d{4}-\d\d-\d\d \d\d:\d\d  已复核  r10/);
  assert.match(view, /已知 1 回合，共 28 Token（未命中输入 17，缓存输入 3，输出 8）/);
  await solo(writer, 'newer');
  const replay = readRecent(reader, 'quick', rows[0].run);
  assert.equal(replay.final, 'private-final-quickr10');
  assert.equal(replay.replayed, true);
  assert.equal(replay.newTurns, 0);
  assert.equal(replay.historical, false);
  assert.match(formatReceipt(replay), /本次没有调用模型/);
});

test('only an explicit, clean, bounded summary of the original version is shown on a historical replay', async t => {
  const { writer, reader } = fixture(t);
  const scope = { workspace:'quick', run:'old' };
  const saved = await solo(writer, scope.run);
  change(writer, scope.run, { ...saved, finishedAt:undefined, ticket:'private-ticket' });
  await solo(writer, 'new');
  writer.checkpoint({ ...scope, opId:'note', inputVersion:1, kind:'checkpoint', step:'step', text:'private-body',
    summary:'\x1b[31m金额\u202e' + '🍊'.repeat(46) + 'TRUNCATED\nprivate-second-line' });
  writer.submit({ ...scope, opId:'revise', text:'private-revision', expectedVersion:1 });
  writer.checkpoint({ ...scope, opId:'note-v2', inputVersion:2, kind:'checkpoint', step:'step',
    text:'private-new-body', summary:'private-v2' });
  const rows = listRecent(reader);
  assert.equal(rows[0].run, 'old');
  assert.equal(rows[0].summary, '金额' + '🍊'.repeat(46) + '…');
  assert.doesNotMatch(JSON.stringify(rows) + formatRecent(rows), /private|TRUNCATED|\x1b|\u202e/);
  assert.match(formatRecent(rows), /时间未记录.*历史回执，已有更新/);
  const replay = readRecent(reader, scope.workspace, scope.run);
  assert.equal(replay.historical, true);
  assert.equal(replay.currentVersion, 2);
  assert.equal(replay.final, saved.final);
  assert.equal(replay.ticket, undefined);
});

test('menu 7 resolves repeated selections against its displayed order without invoking a model or recovery', async t => {
  const { writer, dir } = fixture(t);
  for (const [key, value] of Object.entries({ CODEX_LEANLINK_HOME:dir, CODEX_LEANLINK_WORKSPACE:'pinned' })) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  await solo(writer, 'first', 'pinned');
  await solo(writer, 'second', 'pinned');
  await solo(writer, 'second', 'other');
  const reject = () => assert.fail('reading history must not dispatch or preview a job');
  const logs = [];
  const log = value => {
    logs.push(value);
    if (value.includes('历史用量')) {
      assert.doesNotMatch(value, /private|other/);
      // A write to the older run after display promotes it to the top.
      writer.submit({ workspace:'pinned', run:'first', expectedVersion:1, opId:'revise', text:'private-new-input' });
    }
  };
  await interactive({ input:Readable.from(['7\n0\n3\n1x\n/run\n/confirm\n1\n2\n\n']),
    log, review:reject, previewResume:reject, resumeQuick:reject });
  const output = logs.join('\n');
  assert.match(output, /private-final-pinnedsecond[\s\S]*旧记录[\s\S]*private-final-pinnedfirst/);
  assert.equal(output.match(/本次没有调用模型/g)?.length, 2);
  assert.doesNotMatch(output, /private-final-other|private-new-input/);
});

test('a partial pair, a recovery in progress and the final receipt carry distinct usage and status', async t => {
  const { writer, reader } = fixture(t);
  const first = await quickReview(writer, pair, { review:async ({ step }) => {
    if (step === 'a') return result('private-A');
    throw Object.assign(new Error('private-timeout'), { started:true, reason:'deadline' });
  } });
  assert.equal(first.reason, 'partial');
  const rows = listRecent(reader);
  assert.match(formatRecent(rows), /未完成.*pair\n.*已知 1 回合，共 28 Token.*用量未知 1 回合/);
  const { ticket } = previewResume(writer, pair);
  const gate = Promise.withResolvers();
  const pending = resumeQuick(writer, { ...pair, ticket, maxTurns:2 }, { review:async ({ step }) => {
    await gate.promise;
    return step ? result('private-B') : result(JSON.stringify({ final:'recovered', results:{ a:ok, b:ok } }));
  } });
  try {
    const progress = listRecent(reader);
    assert.equal(progress[0].status, 'unconfirmed');
    assert.equal(progress[0].unknownTurns, null);
    assert.match(formatRecent(progress), /结果未确认.*\n.*总回合数未确认/);
    const replay = readRecent(reader, pair.workspace, pair.run);
    assert.equal(replay.status, 'unconfirmed');
    assert.doesNotMatch(formatReceipt(replay), /菜单 6/);
  } finally { gate.resolve(); }
  await pending;
  const done = listRecent(reader);
  assert.equal(done[0].status, 'reviewed');
  assert.match(formatRecent(done), /已知 3 回合，共 84 Token.*用量未知 1 回合/);
  assert.doesNotMatch(JSON.stringify(done) + formatRecent(done), /private|recovered|ticket/);
  assert.ok(!JSON.stringify(done).includes(ticket));
  const replay = readRecent(reader, pair.workspace, pair.run);
  assert.equal(replay.final, 'recovered');
  assert.equal(replay.newTurns, 0);
  assert.equal(replay.calls.length, 2);
});

test('a legacy pair with a rejected reader never releases its aggregate in the history view', async t => {
  const { writer, reader } = fixture(t);
  const saved = await quickReview(writer, pair, { review:async ({ step }) => step ? result(step) :
    result(JSON.stringify({ final:'private-aggregate', results:{ a:ok, b:{ ...ok, decision:'rejected', quote:'B' } } })) });
  assert.equal(saved.status, 'disputed');
  change(writer, pair.run, { ...saved, pair:undefined, status:'reviewed', final:'private-aggregate' });
  assert.equal(listRecent(reader)[0].status, 'disputed');
  const replay = readRecent(reader, pair.workspace, pair.run);
  assert.equal(replay.final, undefined);
  assert.match(formatReceipt(replay), /有分歧/);
});

test('lost, damaged and mis-scoped receipts cannot reveal content or appear free', async t => {
  const { writer, reader } = fixture(t);
  const good = await solo(writer, 'good');
  const bad = await solo(writer, 'bad');
  change(writer, bad.run, null);
  assert.equal(readRecent(reader, 'quick', bad.run).status, 'unconfirmed');
  assert.doesNotMatch(formatRecent(listRecent(reader, 'quick', 1)), /共 0 Token|用量未知 0 回合/);
  for (const payload of ['{', JSON.stringify(good), JSON.stringify({ ...bad, workspace:'other' })]) {
    writer.db.prepare("UPDATE quick_reviews SET receipt=? WHERE run='bad'").run(payload);
    const rows = listRecent(reader);
    assert.deepEqual(rows.map(r => r.status), ['unconfirmed', 'reviewed']);
    assert.doesNotMatch(formatRecent(rows), /private|other/);
    assert.throws(() => readRecent(reader, 'quick', bad.run), { code:'ARCHIVE_INTEGRITY' });
  }
  change(writer, bad.run, { ...bad, calls:[{ usage:{ input:1, cached:2, output:3 } }] });
  assert.equal(listRecent(reader)[0].unknownTurns, 1);
  assert.equal(readRecent(reader, 'quick', bad.run).calls[0].usage, null);
});
