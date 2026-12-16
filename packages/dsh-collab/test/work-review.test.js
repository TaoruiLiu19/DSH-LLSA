import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { CollaborationStore } from '../src/store.js';
import { CollaborationManager } from '../src/manager.js';
import { ReviewWorkspace } from '../src/review-workspace.js';
import { LocalWorkspace } from '../src/local-workspace.js';

const PRICE = Object.freeze({
  id: 'test-price', currency: 'USD', provider: 'deepseek-official', model: 'deepseek-flash', source: 'unit-test',
  perMillion: { cacheHit: 0.1, cacheMiss: 1, cacheWrite: 1, output: 2 },
});
const sha = (text) => createHash('sha256').update(text).digest('hex');
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeBackend() {
  const active = new Map(), started = [], deliveries = [];
  return {
    active, started, deliveries,
    getAgent(id) { return { id }; }, modelProfile() { return 'test-unverified'; },
    async start(input) {
      let resolve;
      const promise = new Promise((res) => { resolve = res; });
      const handle = { result: promise, disposeCount: 0, async dispose() { this.disposeCount++; resolve({ stopReason: 'aborted', output: [] }); } };
      active.set(input.childId, { resolve, handle }); started.push(input); return handle;
    },
    async deliver(input) { deliveries.push(input); return { messageId: input.messageId, accepted: true }; },
    resolve(childId) { active.get(childId).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'settled' }] }); },
  };
}

function createLlm(handler) {
  const calls = [];
  return {
    calls,
    stream(options) {
      const prompt = options.messages[0].content[0].text;
      const call = { provider: options.provider, model: options.model, system: options.system, prompt, options };
      const index = calls.length; calls.push(call);
      const item = handler({ prompt, system: options.system, index, call });
      return (async function* () {
        const resolved = await item;
        if (resolved?.error) throw resolved.error;
        if (typeof resolved?.text === 'string') yield { type: 'text-delta', index: 0, text: resolved.text };
        yield { type: 'usage', usage: resolved?.usage ?? { inputTokens: 120, outputTokens: 40, totalTokens: 160 } };
        yield { type: 'finish', reason: resolved?.finish ?? { kind: 'stop' } };
      })();
    },
  };
}

function fixture(t, { handler, groupSectionResults = true, maxOutputTokens = 16384 } = {}) {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'llsa-work-review-'));
  const store = new CollaborationStore({ stateDir: scratch.path });
  const backend = fakeBackend();
  const manager = new CollaborationManager({ store, backend, allowPaidManagedChildren: true,
    groupSectionResults, maxOutputTokens, maxRunTokens: 2000000 });
  const llm = createLlm(handler);
  const reviewWorkspace = new ReviewWorkspace({ store, llm, countTokens: (text) => Math.ceil(String(text).length / 4),
    priceCatalog: new Map([[JSON.stringify(['deepseek-official', 'deepseek-flash']), PRICE]]), manager,
    config: { pressureCooldownMs: 20, pressureMaxWaitMs: 500 } });
  manager.reviewWorkspace = reviewWorkspace;
  const root = { id: 'root' };
  manager.bindRoot(root.id, { runId: 'r1', ticketId: 't1', assignmentId: 'a1' });
  t.after(async () => {
    reviewWorkspace.close(); await manager.close(); await tick(); store.close(); scratch.remove();
  });
  const setInput = (text) => manager.syncNativeInput('r1', { text, version: sha(text) });
  const submit = async (childId, result, stepId = 'submit') => {
    const published = manager.publish(childId, { stepId, result, final: true });
    assert.equal(published.submitted, true);
    const settlement = manager.settlements.get(childId);
    backend.resolve(childId);
    if (settlement) await settlement;
    await tick();
    return published;
  };
  return { store, backend, manager, llm, reviewWorkspace, root, setInput, submit };
}

const SOURCE = 'Read the ID in every section.\n## West\nID 007\n## East\nID 009\n';
const inputOf = (text) => JSON.stringify({ sources: [{ id: 'request', text }] });

function soloEcho({ prompt }) {
  // Solo system prompt embeds the complete material; a concise echo is deliverable.
  if (prompt.includes('## West')) return { text: 'West is 007; East is 009.' };
  return { text: 'Reviewed.' };
}

test('delegate_sections with review auto previews offline, confirms solo before delivery, and only reviewed items are acceptable', async (t) => {
  const { manager, backend, store, llm, root, setInput, submit } = fixture(t, { handler: soloEcho });
  const input = setInput(inputOf(SOURCE));
  const delegated = await manager.delegateSections(root, {
    input: input.handle, sections: ['s1', 's2'], objective: 'Read the assigned ID.', review: { mode: 'auto' },
  });
  assert.equal(delegated.workItems.length, 2);
  assert.equal(backend.started.length, 2);
  assert.equal(llm.calls.length, 0, 'delegation previews only; no reviewer call before a result exists');
  const [first, second] = delegated.workItems.map((row) => store.getWorkItems('r1').find((item) => item.id === row.workItemId));
  assert.equal(first.reviewBinding.mode, 'auto');
  assert.equal(first.reviewState, 'pending');

  await submit(backend.started[0].childId, { id: '007' });
  // One item is still running, so the grouped batch is not delivered yet.
  assert.equal(backend.deliveries.length, 0);
  assert.equal(llm.calls.length, 1, 'the submitted item was reviewed with one solo call');
  assert.equal(llm.calls[0].system.includes('You are a LeanLink reviewer'), true);

  await submit(backend.started[1].childId, { id: '009' });
  await tick();
  assert.equal(llm.calls.length, 2);
  assert.equal(backend.deliveries.length, 1, 'the batch arrives after both reviews finish');
  const [notification] = store.eventsByKind('r1', 'agent_message');
  const rows = notification.payload.result.results;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.review.state, 'reviewed', JSON.stringify(row.review));
    assert.equal(row.review.deliverable, true);
    assert.match(row.review.receiptId, /^receipt-/);
    assert.equal(typeof row.review.final, 'string');
    assert.ok(row.review.final.length > 0);
  }
  const reviewedItems = store.getWorkItems('r1');
  assert.ok(reviewedItems.every((item) => item.reviewState === 'reviewed' && item.reviewDeliverable === true && item.reviewReceiptId));
  const reviewRuns = store.listRuns().filter((run) => run.source === 'review');
  assert.equal(reviewRuns.length, 2);
  for (const run of reviewRuns) {
    assert.equal(store.eventsByKind(run.id, 'review_preview').length, 1);
    assert.equal(store.eventsByKind(run.id, 'review_receipt').length, 1);
    assert.ok(store.eventsByKind(run.id, 'review_call_started').length === 1);
  }
  assert.equal(store.eventsByKind('r1', 'work_review_result').length, 2);

  const accepted = manager.acceptSections(root.id, { batchId: delegated.batchId, reviews: rows.map((row) => ({
    section: row.section, accepted: true, reason: 'Compared with the independent review receipt.',
  })) }).assessments;
  assert.equal(accepted.every((row) => row.state === 'succeeded'), true);
});

test('pair structured directKeys review binds to work items and an added requirement reuses both accepted branches (main only)', async (t) => {
  const padding = 'Supporting detail for this section: ' + 'the ledger records each confirmed entry separately. '.repeat(12);
  const makeSource = (westId, preamble = 'Read the ID in every section.') =>
    `${preamble}\n## West\nID ${westId}\n${padding}\n## East\nID 009\n${padding}\n`;
  const { manager, backend, store, llm, root, setInput, submit } = fixture(t, {
    handler: ({ prompt, system }) => {
      if (system.includes('independent LeanLink reviewer')) {
        if (prompt.includes('## West')) {
          const id = prompt.includes('ID 008') ? '008' : '007';
          return { text: JSON.stringify({ answer: JSON.stringify({ west: id }), check: `West section lists ID ${id}.`, exceptions: [] }) };
        }
        if (prompt.includes('## East')) {
          return { text: JSON.stringify({ answer: '{"east":"009"}', check: 'East section lists ID 009.', exceptions: [] }) };
        }
        // The right branch source is the submitted candidate itself.
        const candidate = prompt.match(/<<<SOURCE R>>>\s*([\s\S]*?)\s*<<<END SOURCE R>>>/)?.[1]?.trim() ?? '';
        return { text: JSON.stringify({ answer: candidate, check: 'The candidate is a well-formed ID object.', exceptions: [] }) };
      }
      if (system.includes('LeanLink main reviewer')) {
        return { text: JSON.stringify({
          results: [
            { step: 'L', decision: 'accepted', reason: 'West answer matches the source.', quote: '' },
            { step: 'R', decision: 'accepted', reason: 'East answer matches the source.', quote: '' },
          ],
          final: '{"combined":"007-009"}',
        }) };
      }
      throw new Error('unexpected solo call in explicit pair mode');
    },
  });
  const input = setInput(inputOf(makeSource('007')));
  const review = { mode: 'pair', structured: true, directKeys: ['L', 'R'], incremental: true };
  const first = await manager.delegateSections(root, { input: input.handle, sections: ['s1', 's2'],
    objective: 'Extract the two section IDs as JSON.', review });
  assert.equal(first.workItems.length, 2);

  for (const [index, planned] of first.workItems.entries()) {
    const item = store.getWorkItems('r1').find((row) => row.id === planned.workItemId);
    await submit(item.childId, index === 0 ? { west: '007' } : { east: '009' });
  }
  await tick();
  assert.equal(llm.calls.length, 6, 'two pair reviews, three calls each');
  assert.equal(backend.deliveries.length, 1);
  const firstRows = store.eventsByKind('r1', 'agent_message')[0].payload.result.results;
  for (const row of firstRows) {
    assert.equal(row.review.state, 'reviewed', JSON.stringify(row.review));
    assert.equal(row.review.mode, 'pair');
    // Receipts live in their own review runs; the summary carries the id and final.
    // Each work-item review has left = assigned source and right = submitted candidate,
    // so both approved structured branches describe the same assigned section.
    const expected = row.section === 's1' ? { west: '007' } : { east: '009' };
    assert.deepEqual(JSON.parse(row.review.final), { L: expected, R: expected, combined: '007-009' });
  }
  const firstReceipts = store.listRuns().filter((run) => run.source === 'review').flatMap((run) => store.eventsByKind(run.id, 'review_receipt').map((event) => event.payload));
  assert.equal(firstReceipts.length, 2);
  assert.ok(firstReceipts.every((receipt) => receipt.deliverable === true && receipt.calls.length === 3));
  assert.ok(firstReceipts.every((receipt) => JSON.stringify(receipt.copiedKeys) === JSON.stringify(['L', 'R'])));
  manager.acceptSections(root.id, { batchId: first.batchId, reviews: firstRows.map((row) => ({
    section: row.section, accepted: true, reason: 'Independent structured pair review accepted both fields.',
  })) });

  // The user adds a requirement: section bodies stay byte-identical, only the preamble changes.
  const changedSource = makeSource('007', 'Read the ID in every section. Append a dash between the two IDs.');
  const revisedInput = setInput(inputOf(changedSource));
  const revised = await manager.delegateSections(root, {
    input: revisedInput.handle, sections: ['s1', 's2'],
    objective: 'Extract the two section IDs as JSON and join them with a dash.',
    rules: ['Keep every field lowercase.'], review,
  });
  assert.equal(revised.workItems.length, 2);
  const before = llm.calls.length;
  for (const [index, planned] of revised.workItems.entries()) {
    const item = store.getWorkItems('r1').find((row) => row.id === planned.workItemId);
    assert.equal(item.reviewBinding.structured, true, 'the review binding survives the revised input version');
    assert.deepEqual(item.reviewBinding.directKeys, ['L', 'R']);
    await submit(item.childId, index === 0 ? { west: '007' } : { east: '009' });
  }
  await tick();
  assert.equal(llm.calls.length - before, 2, 'only the main reviewer runs for each revised item: both accepted branches are reused');
  assert.ok(llm.calls.slice(before).every((call) => call.system.includes('LeanLink main reviewer')));
  const revisedRows = store.eventsByKind('r1', 'agent_message').at(-1).payload.result.results;
  assert.ok(revisedRows.every((row) => row.review.state === 'reviewed'));
  const revisedReceipts = store.listRuns().filter((run) => run.source === 'review')
    .flatMap((run) => store.eventsByKind(run.id, 'review_receipt').map((event) => event.payload))
    .filter((receipt) => receipt.id !== firstReceipts[0].id && receipt.id !== firstReceipts[1].id);
  assert.equal(revisedReceipts.length, 2);
  for (const receipt of revisedReceipts) {
    assert.equal(receipt.calls.length, 1);
    assert.equal(receipt.calls[0].role, 'main');
    assert.equal(receipt.incremental, true);
    assert.equal(receipt.aggregation.mode, 'incremental');
    assert.ok(receipt.results.every((row) => row.reusedFrom && row.reusedFrom.kind === 'receipt'));
  }

  // Now change only one branch: West source and its submitted candidate. East must be reused.
  const westChanged = makeSource('008');
  const thirdInput = setInput(inputOf(westChanged));
  const third = await manager.delegateSections(root, { input: thirdInput.handle, sections: ['s1', 's2'],
    objective: 'Extract the two section IDs as JSON.', review });
  const beforeThird = llm.calls.length;
  await submit(store.getWorkItems('r1').find((row) => row.id === third.workItems[0].workItemId).childId, { west: '008' });
  await submit(store.getWorkItems('r1').find((row) => row.id === third.workItems[1].workItemId).childId, { east: '009' });
  await tick();
  // West: L reader changed source + R reader changed candidate + main = 3.
  // East's requirement and both branch sources are identical to the first
  // revision, so its complete cached receipt is returned with zero new calls.
  assert.equal(llm.calls.length - beforeThird, 3);
  const priorReceiptIds = new Set([...firstReceipts, ...revisedReceipts].map((receipt) => receipt.id));
  const thirdReceipts = store.listRuns().filter((run) => run.source === 'review')
    .flatMap((run) => store.eventsByKind(run.id, 'review_receipt').map((event) => event.payload))
    .filter((receipt) => !priorReceiptIds.has(receipt.id));
  assert.equal(thirdReceipts.length, 1);
  const westReceipt = thirdReceipts[0];
  assert.deepEqual(westReceipt.calls.map((call) => call.role + ':' + (call.step ?? '')).sort(), ['main:main', 'reader:L', 'reader:R']);
  const eastItem = store.getWorkItems('r1').find((item) => item.id === third.workItems[1].workItemId);
  assert.ok(priorReceiptIds.has(eastItem.reviewReceiptId), 'unchanged East reused its earlier receipt');
  assert.equal(eastItem.reviewState, 'reviewed');
});

test('a rejected review is not acceptable; rejecting and retrying with changed content produces a deliverable receipt', async (t) => {
  let reject = true;
  const { manager, backend, store, llm, root, setInput, submit } = fixture(t, { groupSectionResults: false, handler: ({ prompt, system }) => {
    if (system.includes('independent LeanLink reviewer')) {
      if (prompt.includes('Section L source')) return { text: 'West is 007.' };
      return { text: 'East is 009.' };
    }
    if (system.includes('LeanLink main reviewer')) {
      if (reject) return { text: JSON.stringify({ results: [
        { step: 'L', decision: 'accepted', reason: 'West matches the source.', quote: '' },
        { step: 'R', decision: 'rejected', reason: 'The submitted ID is not the source ID.', quote: '{"id":"999"}' },
      ], final: '' }) };
      return { text: JSON.stringify({ results: [
        { step: 'L', decision: 'accepted', reason: 'West matches the source.', quote: '' },
        { step: 'R', decision: 'accepted', reason: 'Corrected East candidate matches the source ID.', quote: '' },
      ], final: 'West 007, East 009.' }) };
    }
    throw new Error('unexpected route');
  } });
  const input = setInput(inputOf(SOURCE));
  const delegated = await manager.delegateSections(root, { input: input.handle, sections: ['s1', 's2'],
    objective: 'Report both IDs.', review: { mode: 'pair' } });
  // Only one child runs at a time (maxActive default 2, both section items), submit East first so it is rejected.
  const items = store.getWorkItems('r1');
  const east = items.find((item) => item.sectionDispatch.selector === 's2');
  await submit(east.childId, { id: '999' });
  await tick();
  const afterReject = store.getWorkItems('r1').find((item) => item.id === east.id);
  assert.equal(afterReject.reviewState, 'rejected', JSON.stringify(afterReject.reviewError));
  assert.equal(afterReject.reviewDeliverable, false);
  const eastReceiptId = afterReject.reviewReceiptId;
  const rejectedSummary = store.eventsByKind('r1', 'work_review_result').find((event) => event.payload.workItemId === east.id && event.payload.state === 'rejected');
  assert.ok(rejectedSummary);
  assert.equal(rejectedSummary.payload.final, undefined, 'a rejected review never exposes final deliverable text');
  assert.equal(rejectedSummary.payload.results.find((row) => row.step === 'R').decision, 'rejected');

  assert.throws(() => manager.accept(root.id, { workItemId: east.id, accepted: true, reason: 'Looks fine' }), { code: 'REVIEW_REJECTED' });
  const first = manager.accept(root.id, { workItemId: east.id, accepted: false, reason: 'Review found the wrong ID; retry with the source ID.' });
  assert.equal(first.state, 'rejected');
  const retry = await manager.delegateSections(root, { input: input.handle, sections: ['s2'],
    objective: 'Report both IDs.', review: { mode: 'pair' }, retries: [{ section: 's2', workItemId: east.id }] });
  assert.equal(retry.workItems.length, 1);
  reject = false;
  const retried = store.getWorkItems('r1').find((item) => item.id === east.id);
  await submit(retried.childId, { id: '009' });
  await tick();
  const acceptedItem = store.getWorkItems('r1').find((item) => item.id === east.id);
  assert.equal(acceptedItem.reviewState, 'reviewed');
  assert.notEqual(acceptedItem.reviewReceiptId, eastReceiptId);
  assert.equal(acceptedItem.reviewDeliverable, true);
  // West was still running the whole time; finish it so the fixture shuts down cleanly.
  const west = store.getWorkItems('r1').find((item) => item.sectionDispatch.selector === 's1' && item.id !== east.id);
  await submit(west.childId, { id: '007' });
  await tick();
});

test('an incomplete review blocks acceptance fail-closed and can be retried on the same work item', async (t) => {
  let failOnce = true;
  const { manager, backend, store, llm, root, setInput, submit } = fixture(t, { groupSectionResults: false, handler: ({ prompt, system }) => {
    if (system.includes('LeanLink main reviewer')) throw new Error('solo review should not be a main call');
    if (failOnce) {
      failOnce = false;
      return { error: Object.assign(new Error('provider unavailable'), { status: 503 }) };
    }
    return { text: 'West is 007; East is 009.' };
  } });
  const input = setInput(inputOf(SOURCE));
  const delegated = await manager.delegateSections(root, { input: input.handle, sections: ['s1'],
    objective: 'Read the assigned ID.', review: { mode: 'auto' } });
  const item = store.getWorkItems('r1').find((row) => row.id === delegated.workItems[0].workItemId);
  await submit(item.childId, { id: '007' });
  await tick();
  const failed = store.getWorkItems('r1').find((row) => row.id === item.id);
  assert.equal(failed.reviewState, 'failed');
  assert.equal(failed.reviewError.code, 'MODEL_FAILURE');
  const delivered = store.eventsByKind('r1', 'agent_message').map((message) => message.payload.result).find((row) => row?.review);
  assert.ok(delivered, 'the delivered result carries its review state');
  assert.equal(delivered.review.state, 'failed');
  assert.equal(delivered.review.error.code, 'MODEL_FAILURE');
  assert.throws(() => manager.accept(root.id, { workItemId: item.id, accepted: true, reason: 'Looks fine' }), { code: 'REVIEW_FAILED' });
  manager.accept(root.id, { workItemId: item.id, accepted: false, reason: 'Review failed; retry after the provider recovers.' });

  const retry = await manager.delegateSections(root, { input: input.handle, sections: ['s1'],
    objective: 'Read the assigned ID.', review: { mode: 'auto' }, retries: [{ section: 's1', workItemId: item.id }] });
  assert.equal(retry.workItems[0].workItemId, item.id);
  const retried = store.getWorkItems('r1').find((row) => row.id === item.id);
  await submit(retried.childId, { id: '007' });
  await tick();
  const reviewed = store.getWorkItems('r1').find((row) => row.id === item.id);
  assert.equal(reviewed.reviewState, 'reviewed');
  assert.equal(reviewed.reviewDeliverable, true);
  assert.equal(llm.calls.length, 2, 'the failed solo attempt was not repeated internally; the retry made one new call');
  const decision = manager.accept(root.id, { workItemId: item.id, accepted: true, reason: 'Independent review delivered.' });
  assert.equal(decision.state, 'succeeded');
});

function localContext(manager, answer) {
  return { agents: { create: async ({ sessionId }) => {
    let published = false;
    const { promise: done, resolve: finish } = Promise.withResolvers();
    const agent = {
      id: sessionId,
      followup() {
        if (published) return;
        published = true;
        queueMicrotask(() => {
          try { manager.publish(sessionId, { stepId: 'final', result: { summary: answer }, final: true }); }
          finally { finish(); }
        });
      },
      async whenIdle() { await done; },
      session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: answer }] }] },
    };
    return { agent, dispose: async () => {} };
  } } };
}

test('a local task with review runs the host review on its final answer and only completes when deliverable', async (t) => {
  const { manager, store, llm, reviewWorkspace } = fixture(t, { groupSectionResults: false, handler: ({ system }) => {
    if (system.includes('independent LeanLink reviewer')) {
      return { text: JSON.stringify({ answer: 'ok', check: 'source supports the summary', exceptions: [] }) };
    }
    if (system.includes('LeanLink main reviewer')) {
      return { text: JSON.stringify({ results: [
        { step: 'L', decision: 'accepted', reason: 'The source requirement supports the answer.', quote: '' },
        { step: 'R', decision: 'rejected', reason: 'The candidate omits the required example.', quote: 'A local answer.' },
      ], final: '' }) };
    }
    return { text: 'Reviewed and corrected local answer.' };
  } });
  const workspace = new LocalWorkspace({ manager, ctx: localContext(manager, 'A local answer.'), maxRequests: 12 });
  t.after(async () => { await workspace.close(); });
  assert.equal(workspace.status().review, undefined);

  // 1) Solo review (auto cold start stays solo) accepts and the job completes with its review attached.
  const accepted = await workspace.startTask({ requestId: 'local-review-ok', prompt: 'Explain the required example.', review: { mode: 'auto' } });
  assert.equal(accepted.review, undefined);
  await workspace.jobs.get(accepted.id).promise;
  const done = workspace.getTask(accepted.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.review.state, 'reviewed');
  assert.equal(done.review.deliverable, true);
  assert.match(done.review.receiptId, /^receipt-/);
  assert.equal(llm.calls.length, 1);
  assert.ok(llm.calls[0].prompt.includes('Explain the required example.'));
  assert.equal(store.eventsByKind(done.runId, 'local_task_review').length, 1);
  assert.ok(store.listRuns().some((run) => run.id.startsWith('review-') && run.source === 'review'));

  // 2) Pair review rejects the answer: the local job must not report completion.
  const rejected = await workspace.startTask({ requestId: 'local-review-pair', prompt: 'Explain the required example.', review: { mode: 'pair' } });
  await workspace.jobs.get(rejected.id).promise;
  const failed = workspace.getTask(rejected.id);
  assert.equal(failed.status, 'needs_attention');
  assert.equal(failed.error.code, 'REVIEW_REJECTED');
  assert.equal(failed.review.state, 'rejected');
  assert.equal(failed.review.deliverable, false);
  assert.equal(failed.review.final, undefined);
  // Solo call + one rejected pair review (two readers + main).
  assert.equal(llm.calls.length, 4);
  // Validation errors never start a job or call a reviewer.
  await assert.rejects(workspace.startTask({ requestId: 'local-review-bad', prompt: 'x', review: { mode: 'solo', incremental: true } }), { code: 'INVALID_INPUT' });
  assert.equal(workspace.jobs.size, 2);
});

test('a submitted item whose review was interrupted by a restart fails closed instead of staying pending forever', async (t) => {
  const { manager, store, root, setInput } = fixture(t, { handler: () => ({ text: 'never called' }) });
  const input = setInput(inputOf(SOURCE));
  const delegated = await manager.delegateSections(root, { input: input.handle, sections: ['s1'],
    objective: 'Read the assigned ID.', review: { mode: 'auto' } });
  const item = store.getWorkItems('r1').find((row) => row.id === delegated.workItems[0].workItemId);
  assert.equal(item.reviewState, 'pending');
  // Simulate a process that saved the child's submission but died before the review finished.
  store.saveWorkItem({ ...item, state: 'submitted' });
  const recovered = new CollaborationManager({ store });
  t.after(async () => { await recovered.close(); });
  const after = store.getWorkItems('r1').find((row) => row.id === item.id);
  assert.equal(after.reviewState, 'failed');
  assert.equal(after.reviewError.code, 'REVIEW_INTERRUPTED');
  const recoveryEvent = store.eventsByKind('r1', 'work_review_result').find((event) => event.payload.workItemId === item.id);
  assert.equal(recoveryEvent.payload.error.code, 'REVIEW_INTERRUPTED');
  assert.equal(recovered.workStatus(after).review.state, 'failed');
});
