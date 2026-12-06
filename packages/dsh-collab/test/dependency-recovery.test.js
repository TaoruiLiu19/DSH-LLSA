import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CollaborationManager } from '../src/manager.js';
import { statusView } from '../src/status-view.js';
import { CollaborationStore } from '../src/store.js';

function fixture(t, { native = false } = {}) {
  const rootDir = fileURLToPath(new URL('../.test-state/', import.meta.url));
  mkdirSync(rootDir, { recursive: true });
  const stateDir = mkdtempSync(join(rootDir, 'dependency-recovery-'));
  const started = [];
  const handles = new Map();
  const deliveries = [];
  const backend = {
    canStartFree: () => true,
    getAgent: id => ({ id }),
    async start({ childId }) {
      const { promise, resolve } = Promise.withResolvers();
      handles.set(childId, resolve);
      started.push(childId);
      return { result: promise, async dispose() { resolve({ stopReason: 'aborted', output: [] }); } };
    },
    async deliver({ messageId }) {
      deliveries.push(messageId);
      return { messageId };
    },
  };
  const root = { id: 'root' };
  let store;
  let manager;
  function open() {
    store = new CollaborationStore({ stateDir });
    manager = new CollaborationManager({ store, backend });
    manager.bindRoot(root.id, { runId: 'run', ...(native ? { ticketId: 'ticket', assignmentId: 'assignment' } : {}) });
    return manager;
  }
  open();
  const work = id => store.getWorkItems('run').find(item => item.id === id);
  const complete = async (childId, stopReason = 'completed') => {
    if (stopReason === 'completed') manager.publish(childId, { final: true, result: { summary: 'Verified fixture.' } });
    handles.get(childId)({ stopReason, output: [] });
    await manager.settlements.get(childId);
    await setImmediate();
  };
  t.after(async () => {
    await manager.close();
    store.close();
    const rel = relative(resolve(rootDir), resolve(stateDir));
    assert.ok(rel.startsWith('dependency-recovery-') && !isAbsolute(rel));
    rmSync(stateDir, { recursive: true, force: true });
  });
  return { manager, store, root, started, deliveries, complete, work, async reopen() {
    await manager.close();
    store.close();
    return open();
  } };
}

test('a failed prerequisite is visible through the chain and one authorized retry unblocks it after acceptance', async t => {
  const { manager, root, started, deliveries, complete, work } = fixture(t);
  const first = await manager.delegate(root, { objective: 'Gather evidence', workItemId: 'first' });
  await manager.delegate(root, { objective: 'Produce report', workItemId: 'second', dependsOn: ['first'] });
  await manager.delegate(root, { objective: 'Verify report', workItemId: 'third', dependsOn: ['second'] });
  assert.deepEqual(started, [first.childId]);

  await complete(first.childId, 'error');
  const blocked = [{ workItemId: 'first', state: 'failed' }];
  assert.deepEqual(manager.workStatus(work('second')).blockedBy, blocked);
  assert.deepEqual(manager.workStatus(work('third')).blockedBy, blocked);
  assert.deepEqual(statusView(manager, root.id, 'run').workItems.find(item => item.id === 'third').blockedBy, blocked);
  assert.equal(work('third').state, 'ready');
  await manager.schedule('run');
  await manager.schedule('run');
  assert.deepEqual(started, [first.childId]);
  assert.equal(deliveries.length, 1, 'Only the failed prerequisite emits its existing result notice');

  const retried = await manager.delegate(root, { objective: 'Gather evidence using alternate source', retryOf: 'first' });
  await complete(retried.childId);
  assert.deepEqual(manager.workStatus(work('third')).blockedBy, [{ workItemId: 'first', state: 'submitted' }]);
  assert.equal(started.length, 2, 'A submitted prerequisite still waits for parent acceptance');

  manager.accept(root.id, { workItemId: 'first', accepted: true, reason: 'Checked evidence' });
  await setImmediate();
  assert.equal(started.length, 3);
  assert.equal(work('second').state, 'running');
  assert.deepEqual(manager.workStatus(work('third')).blockedBy, [{ workItemId: 'second', state: 'running' }]);
  await complete(work('second').childId);
  manager.accept(root.id, { workItemId: 'second', accepted: true, reason: 'Checked report' });
  await setImmediate();
  assert.equal(started.length, 4);
  assert.equal(work('third').state, 'running');
});

test('a retry cannot install a transitive cycle or mutate the existing queue', async t => {
  const { manager, store, root, started, complete, work } = fixture(t);
  const first = await manager.delegate(root, { objective: 'Gather evidence', workItemId: 'first' });
  await manager.delegate(root, { objective: 'Produce report', workItemId: 'second', dependsOn: ['first'] });
  await manager.delegate(root, { objective: 'Verify report', workItemId: 'third', dependsOn: ['second'] });
  await complete(first.childId, 'error');
  const watermark = store.highWater('run');

  await assert.rejects(manager.delegate(root, { objective: 'Try again', retryOf: 'first', dependsOn: ['third'] }),
    { code: 'DEPENDENCY_CYCLE' });
  assert.equal(store.highWater('run'), watermark);
  assert.equal(work('first').state, 'failed');
  assert.equal(work('first').attemptId, first.attemptId);
  assert.deepEqual(work('second').dependsOn, ['first']);
  assert.deepEqual(work('third').dependsOn, ['second']);
  assert.deepEqual(started, [first.childId]);
});

test('a persisted ordinary native work item starts once after restart under the original input and assignment', async t => {
  const { manager, root, started, work, reopen } = fixture(t, { native: true });
  const input = text => ({ text, version: createHash('sha256').update(text).digest('hex') });
  const originalInput = input('Original input');
  manager.syncNativeInput('run', originalInput);
  manager.pause('run', true);
  const request = { objective: 'Draft the work while I am away' };
  const original = await manager.delegate(root, request);
  assert.equal(original.state, 'ready');
  assert.deepEqual(started, []);

  const recovered = await reopen();
  const assignment = { id: 'replacement', state: 'running' };
  let snapshot = input('New input');
  recovered.attachBridge({
    snapshot: () => ({ tickets: [{ ticket: { assignments: [assignment] }, assignmentId: assignment.id, workerSessionId: root.id }] }),
    inputSnapshot: () => snapshot,
  });
  recovered.pause('run', false);
  await recovered.resumeQueuedWork(root.id);
  assert.deepEqual(started, []);

  assignment.id = 'assignment';
  await recovered.resumeQueuedWork(root.id);
  assert.deepEqual(started, [], 'A stale input snapshot cannot authorize the queued attempt');
  snapshot = originalInput;
  await Promise.all([recovered.resumeQueuedWork(root.id), recovered.resumeQueuedWork(root.id)]);
  const replay = await recovered.delegate(root, request);
  assert.equal(replay.reused, true);
  assert.equal(replay.attemptId, original.attemptId);
  assert.deepEqual(started, [original.childId]);
  assert.equal(work(original.workItemId).state, 'running');
});

test('startup recovery leaves a queued record with dispatch evidence for reconciliation', async t => {
  const { manager, store, root, started, work, reopen } = fixture(t);
  manager.pause('run', true);
  const original = await manager.delegate(root, { objective: 'Run a tool with side effects' });
  store.appendEvent({ runId: 'run', stepId: original.workItemId, attemptId: original.attemptId,
    kind: 'delegation_input', payload: { recipient: original.childId, prompt: 'Previously dispatched' } });

  const recovered = await reopen();
  recovered.pause('run', false);
  await recovered.schedule('run');
  assert.deepEqual(started, []);
  assert.equal(work(original.workItemId).attemptId, original.attemptId);
  assert.equal(work(original.workItemId).state, 'unknown');
});
