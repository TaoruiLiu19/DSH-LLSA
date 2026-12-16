import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationManager } from '../src/manager.js';
import { CollaborationStore } from '../src/store.js';
import { createDshBackend } from '../src/dsh-adapter.js';

// Use the actual adapter but keep the native activation suspended at its entry point.
function fixture(t, closeTimeoutMs = 1000) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'dsh-start-cancel-'));
  const store = new CollaborationStore({ stateDir: dir.path });
  const requests = [];
  const root = { id: 'root', ctx: { get: () => undefined } };
  const backend = createDshBackend({
    agents: { get: () => undefined },
    subagents: {
      waitForChildren() {},
      startActivation({ signal, childId, request }) {
        assert.equal(request.parent, root);
        const start = Promise.withResolvers();
        const result = Promise.withResolvers();
        const handle = {
          disposals: 0, result: result.promise,
          async dispose() {
            this.disposals++;
            result.reject(new Error('native activation released'));
          },
        };
        requests.push({ start, result, signal, childId, handle });
        return start.promise;
      },
    },
  }, {});
  const manager = new CollaborationManager({ store, backend, allowPaidManagedChildren: true, closeTimeoutMs });
  manager.bindRoot(root.id, { runId: 'r1', ticketId: 't1', assignmentId: 'a1' });
  const launch = () => manager.delegate(root, { objective: 'Review supplied evidence' });
  t.after(async () => {
    await manager.close();
    store.close();
    dir.remove();
  });
  return { root, launch, manager, store, requests };
}

test('interrupt reaches DSH before start resolves and a rejected start settles as cancelled', async t => {
  const { launch, manager, store, requests } = fixture(t);
  const pending = launch();
  const { childId, signal, start } = requests[0];
  signal.addEventListener('abort', () => start.reject(signal.reason), { once: true });
  await manager.interrupt('r1', childId);
  assert.equal(signal.aborted, true);
  assert.equal((await pending).state, 'cancelled');
  assert.equal(store.eventsByKind('r1', 'activation_settled')[0].payload.stopReason, 'aborted');
  assert.equal(manager.handles.size, 0);
  assert.equal(manager.starting.size, 0);
});

test('a late success cannot undo a startup interrupt, even after repeated stop requests', async t => {
  const { launch, manager, store, requests } = fixture(t);
  const pending = launch();
  const { childId, signal, start, handle, result } = requests[0];
  await manager.interrupt('r1', childId);
  await manager.interrupt('r1', childId);
  assert.equal(signal.aborted, true);
  assert.equal(store.getWorkItems('r1')[0].state, 'stopping');
  assert.throws(() => manager.publish(childId, { result: { summary: 'late' }, final: true }), { code: 'STALE_ATTEMPT' });
  result.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'late output' }] });
  start.resolve(handle);
  await pending;
  await manager.settlements.get(childId);
  assert.equal(store.getWorkItems('r1')[0].state, 'cancelled');
  assert.equal(store.eventsByKind('r1', 'interrupt_requested').length, 1);
  assert.equal(store.eventsByKind('r1', 'activation_settled').length, 1);
  assert.equal(handle.disposals, 1);
});

test('replacing the input cancels startup without resurrecting invalidated work', async t => {
  const { launch, manager, store, requests } = fixture(t);
  const pending = launch();
  const { childId, signal, start, handle } = requests[0];
  const text = 'revised task';
  manager.syncNativeInput('r1', { text, version: createHash('sha256').update(text).digest('hex') });
  assert.equal(signal.aborted, true);
  start.resolve(handle);
  await pending;
  await manager.settlements.get(childId);
  assert.equal(store.getWorkItems('r1')[0].state, 'rejected');
  assert.equal(store.eventsByKind('r1', 'activation_settled')[0].payload.stale, true);
  assert.equal(handle.disposals, 1);
});

test('shutdown interrupts running siblings immediately while another start is pending', async t => {
  const { launch, manager, store, requests } = fixture(t);
  const first = launch();
  const live = requests[0];
  live.start.resolve(live.handle);
  await first;
  const second = launch();
  const late = requests[1];
  const closing = manager.close();
  assert.equal(live.signal.aborted, true);
  assert.equal(late.signal.aborted, true);
  late.start.resolve(late.handle);
  await second;
  assert.equal((await closing).drained, true);
  assert.equal(live.handle.disposals, 1);
  assert.equal(late.handle.disposals, 1);
  assert.deepEqual(store.getWorkItems('r1').map(item => item.state), ['cancelled', 'cancelled']);
});

test('a handle arriving after the shutdown deadline is disposed without accessing a closed store', async t => {
  const { launch, manager, store, requests } = fixture(t, 25);
  const pending = launch();
  const { signal, start, handle } = requests[0];
  assert.equal((await manager.close()).unknown, true);
  assert.equal(signal.aborted, true);
  assert.equal(store.getWorkItems('r1')[0].state, 'unknown');
  store.close();
  start.resolve(handle);
  assert.equal((await pending).state, 'unknown');
  assert.equal(handle.disposals, 1);
  assert.equal(manager.handles.size, 0);
  assert.equal(manager.starting.size, 0);
});

test('section dispatch interrupted by shutdown does not read results from the closed store', async t => {
  const { root, manager, store, requests } = fixture(t, 25);
  const text = JSON.stringify({ sources: [{ id: 'source', text: '## First\nID 1\n## Second\nID 2' }] });
  const input = manager.syncNativeInput('r1', { text, version: createHash('sha256').update(text).digest('hex') });
  const pending = manager.delegateSections(root, { input: input.handle, sections: ['s1', 's2'], objective: 'Read the ID' });
  await new Promise(resolve => setImmediate(resolve));
  const { start, handle } = requests[0];
  assert.equal((await manager.close()).unknown, true);
  store.close();
  start.resolve(handle);
  await assert.rejects(pending, { code: 'CLOSING' });
  assert.equal(handle.disposals, 1);
  assert.equal(requests.length, 1);
});
