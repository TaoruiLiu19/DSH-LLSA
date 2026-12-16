import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationStore } from '../src/store.js';
import { CollaborationManager } from '../src/manager.js';
import { ReviewWorkspace } from '../src/review-workspace.js';
import { ReviewPressure, overloadStatus } from '../src/review/pressure.js';
import { tableReview, tableWire } from '../src/review/table-wire.js';
import { dedupeBrief, restoreBrief } from '../src/review/context-dedupe.js';

const PRICE = Object.freeze({
  id: 'test-price', currency: 'USD', provider: 'deepseek-official', model: 'deepseek-flash', source: 'unit-test',
  perMillion: { cacheHit: 0.1, cacheMiss: 1, cacheWrite: 1, output: 2 },
});

function createLlm(handler) {
  const calls = [];
  return {
    calls,
    stream(options) {
      const prompt = options.messages[0].content[0].text;
      const system = options.system;
      const index = calls.length;
      const call = { provider: options.provider, model: options.model, system, prompt, options };
      calls.push(call);
      const item = handler({ prompt, system, index, call });
      return (async function* () {
        const resolved = typeof item === 'function' ? await item() : await item;
        if (resolved?.before) await resolved.before();
        if (resolved?.error) throw resolved.error;
        if (typeof resolved?.text === 'string') yield { type: 'text-delta', index: 0, text: resolved.text };
        yield { type: 'usage', usage: resolved?.usage ?? { inputTokens: 120, outputTokens: 40, totalTokens: 160 } };
        yield { type: 'finish', reason: resolved?.finish ?? { kind: 'stop' } };
      })();
    },
  };
}

function fixture(t, { handler, config = {}, now = Date.now, price = true } = {}) {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'llsa-review-test-'));
  const store = new CollaborationStore({ stateDir: scratch.path });
  const llm = createLlm(handler ?? (() => ({ text: 'unexpected model call' })));
  const priceCatalog = price ? new Map([[JSON.stringify(['deepseek-official', 'deepseek-flash']), PRICE]]) : new Map();
  const workspace = new ReviewWorkspace({ store, llm, countTokens: (text) => Math.ceil(String(text).length / 4),
    priceCatalog, now, config: { previewTtlMs: 60000, pressureCooldownMs: 20, pressureMaxWaitMs: 500, ...config } });
  t.after(() => { workspace.close(); store.close(); scratch.remove(); });
  return { store, llm, workspace, priceCatalog };
}

const plainTask = Object.freeze({
  summary: 'Compare supply and demand and compute the shortage.',
  left: 'Supply confirmed: 12 units. Warehouse A is the only source.',
  right: 'Demand confirmed: 15 units. Orders are all final.',
});

function plainHandler({ onMain } = {}) {
  return ({ prompt, system }) => {
    if (system.includes('independent LeanLink reviewer')) {
      return { text: prompt.includes('Section L source') ? 'Supply is 12 units.' : 'Demand is 15 units.' };
    }
    if (system.includes('LeanLink main reviewer')) {
      if (onMain) return onMain({ prompt, system });
      return { text: JSON.stringify({
        results: [
          { step: 'L', decision: 'accepted', reason: 'Supply 12 units matches the left source.', quote: '' },
          { step: 'R', decision: 'accepted', reason: 'Demand 15 units matches the right source.', quote: '' },
        ],
        final: 'The shortage is 3 units.',
      }) };
    }
    return { text: 'A solo answer.' };
  };
}

test('preview is offline and returns per-route estimates, a ticket and exact confirm limits', async (t) => {
  const { workspace, llm } = fixture(t, { handler: plainHandler() });
  const preview = await workspace.preview({ workspace: 'review', run: 'basic', task: plainTask, mode: 'auto' });
  assert.equal(llm.calls.length, 0, 'preview must not call the model');
  assert.equal(preview.cached, false);
  assert.equal(preview.recommendedMode, 'solo');
  assert.equal(preview.choices.solo.plannedCalls, 1);
  assert.equal(preview.choices.pair.plannedCalls, 3);
  assert.deepEqual(preview.choices.pair.neededReaders, ['L', 'R']);
  assert.ok(preview.choices.pair.estimated.totalTokens > preview.choices.solo.estimated.totalTokens);
  const solo = preview.choices.solo;
  assert.equal(solo.estimated.cost.status, 'estimated');
  assert.equal(solo.estimated.cost.currency, 'USD');
  const expected = (solo.estimated.inputTokens * PRICE.perMillion.cacheMiss + solo.estimated.outputTokens * PRICE.perMillion.output) / 1e6;
  assert.ok(Math.abs(solo.estimated.cost.amount - expected) < 1e-12);
  assert.match(preview.ticket, /^ticket-/);
  assert.ok(Date.parse(preview.expiresAt) > Date.now());
  assert.equal((await workspace.status({ workspace: 'review', run: 'basic' })).previews.length, 1);

  await assert.rejects(workspace.confirm({ ticket: preview.ticket, mode: 'pair', maxTurns: 1 }), { code: 'TURN_LIMIT' });
  assert.equal(llm.calls.length, 0);
  const result = await workspace.confirm({ ticket: preview.ticket, mode: 'pair', maxTurns: 3 });
  assert.equal(result.cached, false);
  assert.equal(result.mode, 'pair');
  assert.equal(result.receipt.deliverable, true);
  assert.equal(result.receipt.final, 'The shortage is 3 units.');
  assert.equal(result.receipt.calls.length, 3);
  assert.deepEqual(result.receipt.calls.map((call) => call.role).sort(), ['main', 'reader', 'reader']);
  assert.equal(result.receipt.calls.every((call) => call.usage && call.usage.inputTokens === 120), true);
  assert.equal(result.receipt.usage.knownCalls, 3);
  assert.equal(result.receipt.usage.unknownCalls, 0);
  assert.equal(result.receipt.cost.status, 'estimated');
  assert.equal(result.receipt.results.every((row) => row.decision === 'accepted'), true);
  assert.equal(llm.calls.length, 3);
  await assert.rejects(workspace.confirm({ ticket: preview.ticket, mode: 'pair', maxTurns: 3 }), { code: 'TICKET_USED' });
  assert.equal(llm.calls.length, 3);

  const again = await workspace.preview({ workspace: 'review', run: 'basic', task: plainTask, mode: 'pair' });
  assert.equal(again.cached, true);
  assert.equal(again.ticket, undefined);
  assert.equal(again.receipt.id, result.receipt.id);
  assert.equal(again.choices.pair.plannedCalls, 0);
  assert.equal(llm.calls.length, 3);

  const autoAgain = await workspace.preview({ workspace: 'review', run: 'basic', task: plainTask, mode: 'auto' });
  assert.equal(autoAgain.cached, true);
  assert.equal(autoAgain.mode, 'pair', 'a cached receipt is preferred over a fresh paid route');
  assert.equal(autoAgain.receipt.id, result.receipt.id);
});

test('expired and unknown tickets are rejected without model calls', async (t) => {
  let clock = 1_800_000_000_000;
  const { workspace, llm } = fixture(t, { handler: plainHandler(), now: () => clock });
  const preview = await workspace.preview({ workspace: 'review', run: 'expiry', task: plainTask, mode: 'solo' });
  clock += 60_001;
  await assert.rejects(workspace.confirm({ ticket: preview.ticket, maxTurns: 1 }), { code: 'TICKET_EXPIRED' });
  await assert.rejects(workspace.confirm({ ticket: 'ticket-not-a-real-ticket', maxTurns: 1 }), { code: 'INVALID_TICKET' });
  assert.equal(llm.calls.length, 0);
});

test('structured pair review copies approved direct fields and incremental revisions reuse accepted branches', async (t) => {
  let leftAnswer = '{"net":17}';
  const { workspace, llm } = fixture(t, {
    handler: ({ prompt, system }) => {
      if (system.includes('independent LeanLink reviewer')) {
        const answer = prompt.includes('Section L source') ? leftAnswer : '{"net":6}';
        return { text: JSON.stringify({ answer, check: 'sales minus refunds', exceptions: [] }) };
      }
      if (system.includes('LeanLink main reviewer')) {
        return { text: JSON.stringify({
          results: [
            { step: 'L', decision: 'accepted', reason: 'Net sales for store A match the left source.', quote: '' },
            { step: 'R', decision: 'accepted', reason: 'Net sales for store B match the right source.', quote: '' },
          ],
          final: '{"total":23}',
        }) };
      }
      return { text: 'solo' };
    },
  });
  const base = {
    summary: 'Return a JSON object. L and R preserve the corresponding store objects; total is their combined net.',
    left: 'A store: sales 20, refunds 3. answer only the JSON object with the store net.\n' +
      'Reference detail for store A: ' + 'the ledger records each confirmed sale and each approved refund separately. '.repeat(18),
    right: 'B store: sales 6, no refunds. answer only the JSON object with the store net.\n' +
      'Reference detail for store B: ' + 'the ledger records each confirmed sale and each approved refund separately. '.repeat(18),
    structured: true,
    directKeys: ['L', 'R'],
  };
  const firstPreview = await workspace.preview({ workspace: 'stores', run: 'net', task: base, mode: 'pair' });
  assert.equal(firstPreview.choices.pair.plannedCalls, 3);
  assert.equal(llm.calls.length, 0);
  const first = await workspace.confirm({ ticket: firstPreview.ticket, mode: 'pair', maxTurns: 3 });
  assert.equal(first.receipt.deliverable, true);
  assert.deepEqual(first.receipt.copiedKeys, ['L', 'R']);
  assert.deepEqual(JSON.parse(first.receipt.final), { L: { net: 17 }, R: { net: 6 }, total: 23 });
  assert.equal(first.receipt.calls.length, 3);
  const mainCall = llm.calls.find((call) => call.system.includes('main reviewer'));
  assert.match(mainCall.prompt, /host will copy these approved top-level fields/);
  const readerCall = llm.calls.find((call) => call.prompt.includes('Section L source'));
  assert.match(readerCall.prompt, /Return one JSON object with exactly answer, check and exceptions/);

  // Only the shared goal changes: both accepted branch answers are reused and
  // the main reviewer is the single planned call.
  const revised = { ...base, incremental: true, summary: base.summary + ' Sort the two stores by net descending if policy asks.' };
  const revisionPreview = await workspace.preview({ workspace: 'stores', run: 'net', task: revised, mode: 'pair' });
  assert.equal(revisionPreview.choices.pair.plannedCalls, 1);
  assert.deepEqual(revisionPreview.choices.pair.neededReaders, []);
  assert.deepEqual(revisionPreview.choices.pair.reused.map((row) => row.step).sort(), ['L', 'R']);
  assert.ok(revisionPreview.choices.pair.reused.every((row) => row.from.kind === 'receipt'));
  const beforeRevision = llm.calls.length;
  const revision = await workspace.confirm({ ticket: revisionPreview.ticket, mode: 'pair', maxTurns: 1 });
  assert.equal(llm.calls.length, beforeRevision + 1);
  assert.equal(revision.receipt.calls.length, 1);
  assert.equal(revision.receipt.calls[0].role, 'main');
  assert.equal(revision.receipt.aggregation.mode, 'incremental');
  assert.deepEqual(revision.receipt.aggregation.omitted.sort(), ['L', 'R']);
  assert.equal(revision.receipt.incremental, true);
  assert.deepEqual(revision.receipt.reused.map((row) => row.step).sort(), ['L', 'R']);
  assert.deepEqual(JSON.parse(revision.receipt.final), { L: { net: 17 }, R: { net: 6 }, total: 23 });
  const incrementalMain = llm.calls.at(-1);
  assert.match(incrementalMain.prompt, /This is an incremental review/);
  assert.match(incrementalMain.prompt, /"approved":\[\{"step":"L"/);
  assert.equal(incrementalMain.prompt.includes('Supply confirmed'), false);

  // Change one branch only: one reader and the main reviewer are planned.
  leftAnswer = '{"net":22}';
  const changed = { ...revised, summary: base.summary, left: base.left.replace('sales 20, refunds 3', 'sales 25, refunds 3') };
  const changedPreview = await workspace.preview({ workspace: 'stores', run: 'net', task: changed, mode: 'pair' });
  assert.equal(changedPreview.choices.pair.plannedCalls, 2);
  assert.deepEqual(changedPreview.choices.pair.neededReaders, ['L']);
  assert.deepEqual(changedPreview.choices.pair.reused.map((row) => row.step), ['R']);
  const beforeChanged = llm.calls.length;
  const changedReceipt = await workspace.confirm({ ticket: changedPreview.ticket, mode: 'pair', maxTurns: 2 });
  assert.equal(llm.calls.length, beforeChanged + 2);
  assert.deepEqual(changedReceipt.receipt.calls.map((call) => call.role + (call.step ? ':' + call.step : '')).sort(), ['main:main', 'reader:L']);
  assert.equal(changedReceipt.receipt.aggregation.mode, 'incremental');
  assert.deepEqual(changedReceipt.receipt.aggregation.omitted, ['R']);
  assert.deepEqual(JSON.parse(changedReceipt.receipt.final), { L: { net: 22 }, R: { net: 6 }, total: 23 });

  // Explicit reuse:false ignores the verified branch cache and dispatches both readers.
  const noReusePreview = await workspace.preview({ workspace: 'stores', run: 'net', task: { ...changed, reuse: false }, mode: 'pair' });
  assert.equal(noReusePreview.choices.pair.plannedCalls, 3);
  assert.deepEqual(noReusePreview.choices.pair.neededReaders, ['L', 'R']);
  assert.deepEqual(noReusePreview.choices.pair.reused, []);
});

test('a failed reader is not repeated: resume preview plans only the missing reader and main reviewer', async (t) => {
  let failRight = true;
  const { workspace, llm } = fixture(t, {
    handler: ({ prompt, system }) => {
      if (system.includes('independent LeanLink reviewer')) {
        if (prompt.includes('Section R source')) {
          if (failRight) return { error: Object.assign(new Error('429 rate limit exceeded'), { status: 429 }) };
          return { text: 'Demand is 15 units.' };
        }
        return { text: 'Supply is 12 units.' };
      }
      if (system.includes('LeanLink main reviewer')) {
        return { text: JSON.stringify({ results: [
          { step: 'L', decision: 'accepted', reason: 'Supply 12 matches the left source.', quote: '' },
          { step: 'R', decision: 'accepted', reason: 'Demand 15 matches the right source.', quote: '' },
        ], final: 'The shortage is 3 units.' }) };
      }
      return { text: 'solo' };
    },
  });
  const preview = await workspace.preview({ workspace: 'resume', run: 'reader', task: plainTask, mode: 'pair' });
  await assert.rejects(workspace.confirm({ ticket: preview.ticket, mode: 'pair', maxTurns: 3 }), { code: 'MODEL_FAILURE' });
  assert.equal(llm.calls.length, 2, 'the parallel attempt contacted both readers once');
  const status = await workspace.status({ workspace: 'resume', run: 'reader' });
  assert.equal(status.receipts.length, 0);
  assert.equal(status.pressure.state, 'pressure');
  assert.equal(status.pressure.limit, 1);
  assert.ok(status.pressure.retryAfterMs > 0);

  failRight = false;
  const resume = await workspace.resumePreview({ workspace: 'resume', run: 'reader', task: plainTask });
  assert.equal(resume.kind, 'review_resume_preview');
  assert.equal(resume.cached, false);
  assert.equal(resume.choices.pair.plannedCalls, 2);
  assert.deepEqual(resume.choices.pair.neededReaders, ['R']);
  assert.deepEqual(resume.choices.pair.reused.map((row) => row.step), ['L']);
  assert.equal(resume.choices.pair.reused[0].from.kind, 'attempt');
  assert.equal(resume.pressure.state, 'pressure');
  const before = llm.calls.length;
  const confirmed = await workspace.confirm({ ticket: resume.ticket, mode: 'pair', maxTurns: 2 });
  assert.equal(llm.calls.length, before + 2, 'only R and the main reviewer call the model');
  assert.equal(confirmed.receipt.deliverable, true);
  assert.deepEqual(confirmed.receipt.calls.map((call) => call.role + (call.step ? ':' + call.step : '')).sort(), ['main:main', 'reader:R']);
  const left = confirmed.receipt.results.find((row) => row.step === 'L');
  assert.equal(left.reusedFrom.kind, 'attempt');
  assert.equal(confirmed.receipt.results.find((row) => row.step === 'R').reusedFrom, undefined);
  assert.equal(confirmed.receipt.results.every((row) => row.decision === 'accepted'), true);
  const mainCall = llm.calls.at(-1);
  assert.match(mainCall.prompt, /Supply is 12 units\./);
  assert.match(mainCall.prompt, /Demand is 15 units\./);
});

test('after an invalid main response, resume preview only reruns the main reviewer and keeps a valid rejection fail-closed', async (t) => {
  let mainMode = 'invalid';
  const { workspace, llm } = fixture(t, {
    handler: ({ system }) => {
      if (system.includes('independent LeanLink reviewer')) {
        return { text: 'reader answer' };
      }
      if (system.includes('LeanLink main reviewer')) {
        if (mainMode === 'invalid') return { text: 'not-json' };
        if (mainMode === 'bad-quote') {
          return { text: JSON.stringify({ results: [
            { step: 'L', decision: 'rejected', reason: 'Supply total is not supported by the source.', quote: 'this quote is absent' },
            { step: 'R', decision: 'accepted', reason: 'Demand figure matches the right source.', quote: '' },
          ], final: 'should not be delivered' }) };
        }
        return { text: JSON.stringify({ results: [
          { step: 'L', decision: 'rejected', reason: 'The left source states 12 units, not the claimed total.', quote: 'Supply confirmed: 12 units.' },
          { step: 'R', decision: 'accepted', reason: 'Demand figure matches the right source.', quote: '' },
        ], final: 'should not be delivered' }) };
      }
      return { text: 'solo' };
    },
  });
  const preview = await workspace.preview({ workspace: 'resume', run: 'main', task: plainTask, mode: 'pair' });
  await assert.rejects(workspace.confirm({ ticket: preview.ticket, mode: 'pair', maxTurns: 3 }), { code: 'INVALID_MAIN_REVIEW' });
  assert.equal(llm.calls.length, 3);
  const resume = await workspace.resumePreview({ workspace: 'resume', run: 'main', task: plainTask });
  assert.equal(resume.choices.pair.plannedCalls, 1);
  assert.deepEqual(resume.choices.pair.neededReaders, []);
  assert.deepEqual(resume.choices.pair.reused.map((row) => row.step).sort(), ['L', 'R']);
  assert.equal(resume.choices.pair.reused.every((row) => row.from.kind === 'attempt'), true);
  assert.equal(resume.ticket !== preview.ticket, true);
  await assert.rejects(workspace.confirm({ ticket: preview.ticket, mode: 'pair', maxTurns: 3 }), { code: 'TICKET_USED' });

  const before = llm.calls.length;
  mainMode = 'valid';
  const rejected = await workspace.confirm({ ticket: resume.ticket, mode: 'pair', maxTurns: 1 });
  assert.equal(llm.calls.length, before + 1, 'readers completed on the failed attempt stay reused');
  assert.equal(rejected.receipt.deliverable, false);
  assert.equal(rejected.receipt.status, 'rejected');
  assert.equal(rejected.receipt.final, undefined);
  assert.equal(rejected.receipt.results.find((row) => row.step === 'L').decision, 'rejected');
  assert.equal(rejected.receipt.results.find((row) => row.step === 'R').decision, 'accepted');
  // A complete rejected receipt for the same input is returned instead of silently spending more calls.
  const replay = await workspace.preview({ workspace: 'resume', run: 'main', task: plainTask, mode: 'pair' });
  assert.equal(replay.cached, true);
  assert.equal(replay.receipt.id, rejected.receipt.id);
  assert.equal(replay.receipt.deliverable, false);
});

test('rejected branch cannot be reused by a later revision', async (t) => {
  let rejectLeft = true;
  const { workspace } = fixture(t, {
    handler: ({ system }) => {
      if (system.includes('independent LeanLink reviewer')) return { text: 'branch answer' };
      if (system.includes('LeanLink main reviewer')) {
        return { text: JSON.stringify({ results: [
          { step: 'L', decision: rejectLeft ? 'rejected' : 'accepted', reason: 'The left source states 12 units; the claimed total is not supported.', quote: rejectLeft ? 'Supply confirmed: 12 units.' : '' },
          { step: 'R', decision: 'accepted', reason: 'Demand figure matches the right source.', quote: '' },
        ], final: rejectLeft ? '' : 'The shortage is 3 units.' }) };
      }
      return { text: 'solo' };
    },
  });
  const preview = await workspace.preview({ workspace: 'decisions', run: 'branch', task: plainTask, mode: 'pair' });
  const rejected = await workspace.confirm({ ticket: preview.ticket, mode: 'pair', maxTurns: 3 });
  assert.equal(rejected.receipt.deliverable, false);
  // Same branch bytes with a new goal: the latest decision for L is rejected,
  // so L must be dispatched again; R was accepted and remains reusable.
  const next = await workspace.preview({ workspace: 'decisions', run: 'branch',
    task: { ...plainTask, summary: plainTask.summary + ' Explain the result in one sentence.' }, mode: 'pair' });
  assert.deepEqual(next.choices.pair.neededReaders, ['L']);
  assert.deepEqual(next.choices.pair.reused.map((row) => row.step), ['R']);
});

test('provided usage is priced per call and unpriced models stay visibly unpriced', async (t) => {
  const priced = fixture(t, { handler: plainHandler() });
  const plan = await priced.workspace.preview({ workspace: 'pricing', run: 'known', task: plainTask, mode: 'solo' });
  assert.equal(plan.choices.solo.estimated.cost.status, 'estimated');
  const receipt = (await priced.workspace.confirm({ ticket: plan.ticket, mode: 'solo', maxTurns: 1 })).receipt;
  assert.equal(receipt.cost.status, 'estimated');
  assert.equal(receipt.cost.currency, 'USD');
  assert.ok(receipt.cost.amount > 0);
  // 120 uncached input at $1/M + 40 output at $2/M = $0.0002.
  assert.ok(Math.abs(receipt.cost.amount - 0.0002) < 1e-12);

  const unpriced = fixture(t, { handler: plainHandler(), price: false });
  const unpricedPlan = await unpriced.workspace.preview({ workspace: 'pricing', run: 'unknown', task: plainTask, mode: 'solo' });
  assert.equal(unpricedPlan.choices.solo.estimated.cost.status, 'unpriced');
  const unpricedReceipt = (await unpriced.workspace.confirm({ ticket: unpricedPlan.ticket, mode: 'solo', maxTurns: 1 })).receipt;
  assert.equal(unpricedReceipt.cost.status, 'unpriced');
  assert.equal(unpricedReceipt.cost.amount, null);
  assert.ok(unpricedReceipt.calls[0].usage);
});

function csv(branchId) {
  const lines = ['order_id,when,amount,warehouse'];
  for (let i = 1; i <= 70; i++) {
    const day = String((i % 28) + 1).padStart(2, '0');
    lines.push(`${branchId}${String(i).padStart(4, '0')},2026-12-${day},${100 + i},A`);
  }
  return lines.join('\n');
}

test('lossless table wire and repeated-context dedupe reduce review material only when reversible', () => {
  const left = 'Find the sum of the amount column.\n' + csv('L');
  const wired = tableWire(left);
  assert.ok(wired.savedBytes > 0);
  assert.ok(wired.rows >= 70);
  assert.match(wired.brief, /\[CSV month\] For every when value below prepend 2026-12-/);
  assert.equal(wired.brief.includes('2026-12-01'), false);
  // Non-matching shapes are returned byte-for-byte unchanged.
  const ordinary = 'This is ordinary prose without a rectangular table.';
  assert.deepEqual(tableWire(ordinary), { brief: ordinary, savedBytes: 0, rows: 0, extraTokens: 0 });

  const common = 'These shared accounting rules apply identically to both branches and must be reviewed. '.repeat(25).trim();
  const task = `Summarize both stores.\n\n【L】\n${common}\nA store net is 17.\n\n【R】\n${common}\nB store net is 6.`;
  const fullBrief = JSON.stringify({ task, candidates: [{ step: 'L', text: 'A store net 17' }, { step: 'R', text: 'B store net 6' }] });
  const tableResult = tableReview(fullBrief);
  assert.equal(tableResult.savedBytes, 0, 'dedupe-sized prose is not a CSV table');
  const deduped = dedupeBrief(tableResult.brief);
  assert.ok(deduped.savedBytes >= 96);
  assert.match(deduped.brief, /@@0@@/);
  assert.equal(restoreBrief(deduped.brief), fullBrief, 'the packed brief must expand byte-for-byte to the original');

  const bothTables = JSON.stringify({ task: `Compare.\n【L】\n${left}\n【R】\n${csv('R')}`, candidates: [{ step: 'L', text: 'a' }, { step: 'R', text: 'b' }] });
  const packedTable = tableReview(bothTables);
  assert.ok(packedTable.savedBytes > 0);
  assert.ok(packedTable.rows >= 140);
  assert.match(packedTable.brief, /\[CSV month\]/);
});

test('pair review applies reversible CSV month encoding on reader and main prompts and records the saved bytes', async (t) => {
  const { workspace, llm } = fixture(t, { handler: plainHandler({
    onMain: ({ prompt }) => {
      assert.match(prompt, /\[CSV month\] For every when value below prepend 2026-12-/);
      return { text: JSON.stringify({ results: [
        { step: 'L', decision: 'accepted', reason: 'Left table total follows the encoded month column.', quote: '' },
        { step: 'R', decision: 'accepted', reason: 'Right table total follows the encoded month column.', quote: '' },
      ], final: 'Both tables were checked.' }) };
    },
  }) });
  // plainHandler returns fixed reader text; only the main response is customized here.
  const task = {
    summary: 'Sum the amount column in both tables and report whether they match.',
    left: 'Table L:\n' + csv('L'), right: 'Table R:\n' + csv('R'),
  };
  const preview = await workspace.preview({ workspace: 'tables', run: 'csv', task, mode: 'pair' });
  const result = await workspace.confirm({ ticket: preview.ticket, mode: 'pair', maxTurns: 3 });
  assert.equal(result.receipt.deliverable, true);
  const readerCalls = llm.calls.filter((call) => call.system.includes('independent LeanLink reviewer'));
  assert.equal(readerCalls.length, 2);
  assert.equal(readerCalls.every((call) => call.prompt.includes('[CSV month] For every when value below prepend 2026-12-')), true);
  assert.equal(readerCalls.every((call) => !call.prompt.includes('2026-12-01')), true);
  assert.ok(result.receipt.table.savedBytes > 0);
  assert.ok(result.receipt.table.rows >= 140);
  assert.ok(result.receipt.aggregation.fullBytes > result.receipt.aggregation.sentBytes);
});

test('transport pressure reduces concurrency to one and admits work again after its cooldown', async (t) => {
  let now = 0;
  const pressure = new ReviewPressure({ now: () => now, sleep: async (ms) => { now += ms; }, cooldownMs: 100, maxWaitMs: 500, defaultLimit: 2 });
  assert.equal(pressure.snapshot().limit, 2);
  assert.equal(overloadStatus({ status: 429 }), 429);
  assert.equal(overloadStatus({ code: 'OVERLOADED' }), 503);
  assert.equal(overloadStatus({ status: 400 }), undefined);
  assert.equal(pressure.noteFailure({ status: 429 }), true);
  assert.equal(pressure.snapshot().limit, 1);
  assert.equal(pressure.snapshot().retryAfterMs, 100);
  let active = 0, max = 0;
  const gate = pressure.run(async () => {
    active++; max = Math.max(max, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
  });
  const queued = pressure.run(async () => {
    active++; max = Math.max(max, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
  });
  await Promise.all([gate, queued]);
  assert.equal(max, 1, 'pressure period admits only one in-flight review call');
  await pressure.waitForCooldown();
  assert.equal(now, 100);
  assert.equal(pressure.snapshot().state, 'normal');
  assert.equal(pressure.snapshot().limit, 2);
  assert.equal(pressure.noteFailure({ status: 400 }), false);
});

test('review tools are offered to root coordinators and never to managed children', t => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'llsa-review-tools-'));
  const store = new CollaborationStore({ stateDir: scratch.path });
  const manager = new CollaborationManager({ store, countTokens: (text) => Math.ceil(text.length / 4) });
  t.after(async () => { await manager.close(); store.close(); scratch.remove(); });
  manager.bindRoot('root', { runId: 'root-run' });
  manager.bindings.set('child', { id: 'child', runId: 'root-run', parentId: 'root', role: 'researcher', state: 'active', workItemId: 'w1', attemptId: 'a1' });
  for (const tool of ['collab_review_preview', 'collab_review_confirm', 'collab_review_resume_preview', 'collab_review_status']) {
    assert.equal(manager.isToolAvailable('root', tool), true, tool + ' should be offered to the root coordinator');
    assert.equal(manager.isToolAvailable('child', tool), false, tool + ' must not be offered to managed children');
  }
  manager.setToolPolicy('root', ['collab_review_preview']);
  assert.equal(manager.isToolAvailable('root', 'collab_review_preview'), true);
  assert.equal(manager.isToolAvailable('root', 'collab_review_confirm'), false);
});

test('a started call without a recorded completion is surfaced as unknown usage and needs explicit retry consent', async (t) => {
  const { workspace, store, llm } = fixture(t, { handler: plainHandler() });
  const preview = await workspace.preview({ workspace: 'crash', run: 'ambiguous', task: plainTask, mode: 'pair' });
  const reviewRun = store.listRuns().find((run) => run.source === 'review' && run.workspace === 'crash');
  assert.ok(reviewRun);
  // Simulate a process dying after the request was admitted but before any
  // completion or failure event could be written.
  store.appendEvent({ runId: reviewRun.id, stepId: 'review', attemptId: 'review', kind: 'review_call_started',
    payload: { callId: 'lost-call', ticket: preview.ticket, role: 'reader', step: 'L', fingerprint: 'lost-fp',
      promptDigest: 'lost-prompt', digest: preview.choices.pair.digest, provider: 'deepseek-official', model: 'deepseek-flash' } });
  const resumed = await workspace.resumePreview({ workspace: 'crash', run: 'ambiguous', task: plainTask, mode: 'pair' });
  assert.equal(resumed.previousUsageUnknown, true);
  assert.deepEqual(resumed.unknownSteps, ['L']);
  assert.deepEqual(resumed.unknownCallIds, ['lost-call']);
  assert.equal(resumed.choices.pair.plannedCalls, 3);
  assert.equal(resumed.kind, 'review_resume_preview');
  await assert.rejects(workspace.confirm({ ticket: resumed.ticket, mode: 'pair', maxTurns: 3 }), { code: 'UNKNOWN_USAGE_UNCONFIRMED' });
  assert.equal(llm.calls.length, 0, 'unknown prior usage must block the retry before any new model call');
  const retried = await workspace.confirm({ ticket: resumed.ticket, mode: 'pair', maxTurns: 3, acceptUnknown: true });
  assert.equal(retried.receipt.deliverable, true);
  assert.equal(llm.calls.length, 3);
  const status = await workspace.status({ workspace: 'crash', run: 'ambiguous' });
  assert.equal(status.previousUsageUnknown, false);
  assert.deepEqual(status.unsettledCalls, []);
});

test('review workspace binds a managed session to the DSH store and enforces its run token limit', async (t) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'llsa-review-account-'));
  const store = new CollaborationStore({ stateDir: scratch.path });
  const manager = new CollaborationManager({ store, countTokens: (text) => Math.ceil(String(text).length / 4), maxRunTokens: 100000, maxOutputTokens: 8192 });
  const llm = createLlm(plainHandler());
  const workspace = new ReviewWorkspace({ store, manager, llm, countTokens: (text) => Math.ceil(String(text).length / 4),
    config: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off', maxOutputTokens: 2048, maxRunTokens: 50000 } });
  t.after(async () => { workspace.close(); await manager.close(); store.close(); scratch.remove(); });
  await workspace.preview({ workspace: 'acct', run: 'bound', task: plainTask, mode: 'solo' });
  const run = store.listRuns().find((row) => row.source === 'review' && row.workspace === 'acct');
  assert.ok(run);
  const sessionId = 'review-session-' + run.id;
  const binding = manager.binding(sessionId);
  assert.equal(binding?.runId, run.id);
  assert.equal(binding?.parentId, null);
  assert.deepEqual(manager.runLimits.get(run.id), { maxOutputTokens: 2048, maxRunTokens: 50000 });
  assert.throws(() => manager.reserveCall(sessionId, 'budget-check', 50001), { code: 'TOKEN_BUDGET' });
});

test('review workspace route defaults follow the DSH host default model when plugin config is empty', async (t) => {
  const { workspace, llm } = fixture(t, { handler: plainHandler() });
  // This instance uses the same module but a host default override.
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'llsa-review-default-'));
  const store = new CollaborationStore({ stateDir: scratch.path });
  const hostModel = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' };
  const ws = new ReviewWorkspace({ store, llm, countTokens: (text) => Math.ceil(String(text).length / 4),
    defaults: hostModel, config: { provider: '', model: '', reasoningEffort: '', previewTtlMs: 60000 } });
  t.after(() => { ws.close(); store.close(); scratch.remove(); });
  const p = await ws.preview({ workspace: 'hostmodel', run: 'defaults', task: plainTask, mode: 'solo' });
  const r = await ws.confirm({ ticket: p.ticket, mode: 'solo', maxTurns: 1 });
  assert.equal(r.receipt.provider, 'deepseek-account');
  assert.equal(r.receipt.model, 'deepseek-flash');
  assert.equal(r.receipt.reasoningEffort, 'high');
  assert.equal(llm.calls.at(-1).provider, 'deepseek-account');
});

test('empty or truncated model responses keep provider-reported usage in review_call_failed', async (t) => {
  const { workspace, store } = fixture(t, { handler: () => ({ text: '', usage: { inputTokens: 77, outputTokens: 123 } }) });
  const p = await workspace.preview({ workspace: 'empty', run: 'failed-usage', task: plainTask, mode: 'solo' });
  await assert.rejects(workspace.confirm({ ticket: p.ticket, mode: 'solo', maxTurns: 1 }), { code: 'EMPTY_MODEL_RESPONSE' });
  const run = store.listRuns().find((row) => row.source === 'review' && row.workspace === 'empty');
  const failed = store.eventsByKind(run.id, 'review_call_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].payload.usage.outputTokens, 123);
  assert.equal(failed[0].payload.usage.inputTokens, 77);
  const status = await workspace.status({ workspace: 'empty', run: 'failed-usage' });
  assert.equal(status.previousUsageUnknown, false, 'a recorded failure is settled, not an unknown in-flight call');
});
