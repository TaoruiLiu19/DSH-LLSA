import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationStore } from '../src/store.js';
import { CollaborationManager } from '../src/manager.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }
function fakeBackend() {
  const active = new Map(), started = [], deliveries = [];
  return {
    active, started, deliveries,
    getAgent(id) { return { id }; }, modelProfile() { return 'test-unverified'; },
    async start(input) {
      const d = deferred();
      const handle = { result: d.promise, async dispose() { d.resolve({ stopReason: 'aborted', output: [] }); } };
      active.set(input.childId, { ...d, handle }); started.push(input); return handle;
    },
    async deliver(input) { deliveries.push(input); return { messageId: input.messageId, accepted: true }; },
    async complete(childId, result = { stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }) {
      active.get(childId).resolve(result); await tick(); await tick(); await tick();
    },
  };
}

function fixture(t, options = {}) {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'llsa-group-children-'));
  const store = new CollaborationStore({ stateDir: scratch.path });
  const backend = fakeBackend();
  const manager = new CollaborationManager({ store, backend, allowPaidManagedChildren: true, maxActiveChildren: 4, ...options });
  const root = { id: 'root' };
  manager.bindRoot(root.id, { runId: 'r1', ticketId: 't1', assignmentId: 'a1' });
  t.after(async () => { await manager.close(); store.close(); scratch.remove(); });
  return { manager, store, backend, root };
}

async function dispatchAndComplete(t, options) {
  const { manager, store, backend, root } = fixture(t, options);
  for (let i = 0; i < 4; i++) await manager.delegate(root, { objective: `Analyze branch ${i}`, role: 'researcher' });
  const items = store.getWorkItems('r1');
  assert.equal(items.length, 4);
  assert.equal(backend.started.length, 4);
  for (let i = 0; i < 4; i++) {
    manager.publish(items[i].childId, { stepId: `branch-${i}`, result: { answer: `A${i}` }, final: true });
    await backend.complete(items[i].childId);
    if (i < 3 && options?.groupChildResults) assert.equal(backend.deliveries.length, 0, 'parent must wait for the rest of the sibling batch');
  }
  await tick(); await tick();
  return { manager, store, backend, root, items };
}

test('groupChildResults delivers four sibling results to the parent in one batch and keeps exact workItem acceptance', async (t) => {
  const { manager, store, backend, root, items } = await dispatchAndComplete(t, { groupChildResults: true });
  assert.equal(backend.deliveries.length, 1, `one wake-up message instead of four ${manager.lastError ?? ''}`);
  const delivery = backend.deliveries[0];
  assert.equal(delivery.recipientId, root.id);
  assert.match(delivery.text, /delegate_batch_results/);
  const message = store.getMessage(delivery.messageId);
  const result = store.getEvent(message.eventId).payload?.result ?? message.result;
  const rows = result?.results ?? JSON.parse(delivery.text.slice(delivery.text.indexOf('{')))?.results;
  assert.ok(rows, 'batch payload carries results');
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((row) => row.workItemId), items.map((item) => item.id));
  assert.deepEqual(rows.map((row) => row.result.answer), ['A0', 'A1', 'A2', 'A3']);
  const batch = store.eventsByKind('r1', 'delegate_batch_planned');
  assert.equal(batch.length, 1);
  assert.equal(batch[0].payload.parentId, root.id);
  assert.equal(batch[0].payload.members.length, 4);
  for (const item of items) {
    const assessed = manager.accept(root.id, { workItemId: item.id, accepted: true, reason: 'Compared with the brief.' });
    assert.equal(assessed.state, 'succeeded');
  }
});

test('groupChildResults is opt-in: without it each child settles with its own parent notification', async (t) => {
  const { backend } = await dispatchAndComplete(t, {});
  assert.equal(backend.deliveries.length, 4);
  for (const delivery of backend.deliveries) assert.match(delivery.text, /workItemId/);
});
