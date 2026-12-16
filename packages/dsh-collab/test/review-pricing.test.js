import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationStore } from '../src/store.js';
import { ReviewWorkspace } from '../src/review-workspace.js';
import { ReviewPriceCatalog, usagePluginPrice, isPeakAt } from '../src/review/pricing.js';

const at = (text) => Date.parse(text);
const key = JSON.stringify(['deepseek-official', 'deepseek-flash']);
const PRICE = Object.freeze({
  id: 'test-price', currency: 'USD', provider: 'deepseek-official', model: 'deepseek-flash', source: 'unit-test',
  perMillion: { cacheHit: 0.1, cacheMiss: 1, cacheWrite: 1, output: 2 },
});
const task = Object.freeze({
  summary: 'Compare supply and demand and compute the shortage.',
  left: 'Supply confirmed: 12 units. Warehouse A is the only source.',
  right: 'Demand confirmed: 15 units. Orders are all final.',
});

test('usage plugin schedule: weekday peak windows, flat weekends, and effective date', () => {
  // 2026-12-16 is a Wednesday.
  assert.equal(isPeakAt(at('2026-12-16T08:59:59+08:00')), false);
  assert.equal(isPeakAt(at('2026-12-16T09:00:00+08:00')), true);
  assert.equal(isPeakAt(at('2026-12-16T11:59:59+08:00')), true);
  assert.equal(isPeakAt(at('2026-12-16T12:00:00+08:00')), false);
  assert.equal(isPeakAt(at('2026-12-16T13:59:59+08:00')), false);
  assert.equal(isPeakAt(at('2026-12-16T14:00:00+08:00')), true);
  assert.equal(isPeakAt(at('2026-12-16T17:59:59+08:00')), true);
  assert.equal(isPeakAt(at('2026-12-16T18:00:00+08:00')), false);
  // Saturday/Sunday are flat off-peak after 2026-08-23.
  assert.equal(isPeakAt(at('2026-12-19T10:00:00+08:00')), false);
  assert.equal(isPeakAt(at('2026-12-20T15:00:00+08:00')), false);
  // Before the weekend rule, a Saturday peak window still counts as peak.
  assert.equal(isPeakAt(at('2026-08-22T10:00:00+08:00')), true);
  assert.equal(isPeakAt(at('2026-08-22T20:00:00+08:00')), false);

  const peak = usagePluginPrice('deepseek-official', 'deepseek-flash', at('2026-12-16T10:00:00+08:00'));
  assert.equal(peak.id, 'usage-plugin:deepseek-v4-flash:peak');
  assert.equal(peak.currency, 'CNY');
  assert.equal(peak.window, 'peak');
  assert.deepEqual({ ...peak.perMillion }, { cacheHit: 0.1, cacheMiss: 3, cacheWrite: 3, output: 9 });
  const offPeak = usagePluginPrice('deepseek-official', 'deepseek-flash', at('2026-12-16T20:00:00+08:00'));
  assert.equal(offPeak.id, 'usage-plugin:deepseek-v4-flash:off-peak');
  assert.deepEqual({ ...offPeak.perMillion }, { cacheHit: 0.05, cacheMiss: 1.5, cacheWrite: 1.5, output: 4.5 });
  // Scope mismatch, unknown model/provider or a date before the schedule stays unpriced.
  assert.equal(usagePluginPrice('openrouter', 'deepseek-flash', at('2026-12-16T20:00:00+08:00')), undefined);
  assert.equal(usagePluginPrice('deepseek-official', 'unknown-model', at('2026-12-16T20:00:00+08:00')), undefined);
  assert.equal(usagePluginPrice('deepseek-official', 'deepseek-flash', at('2026-08-16T20:00:00+08:00')), undefined);
});

test('ReviewPriceCatalog prefers the explicit operator price over the built-in schedule', () => {
  const explicit = new Map([[key, PRICE]]);
  const catalog = new ReviewPriceCatalog({ configured: explicit, now: () => at('2026-12-16T10:00:00+08:00') });
  assert.equal(catalog.get(key).id, 'test-price');
  assert.equal(catalog.get(key).currency, 'USD');

  const scheduled = new ReviewPriceCatalog({ now: () => at('2026-12-16T20:00:00+08:00') });
  assert.equal(scheduled.get(key).currency, 'CNY');
  assert.equal(scheduled.get(key).window, 'off-peak');
  assert.equal(scheduled.get(JSON.stringify(['openrouter', 'deepseek-flash'])), undefined);
  // An explicit instant overrides the catalog clock for window selection.
  assert.equal(scheduled.get(key, at('2026-12-16T10:00:00+08:00')).window, 'peak');
});

function fixture(t, { handler = () => ({ text: 'ok' }), now = Date.now, price = new Map([[key, PRICE]]), config = {}, seeded = [] } = {}) {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'llsa-pricing-test-'));
  const store = new CollaborationStore({ stateDir: scratch.path });
  let index = 0;
  for (const seed of seeded) {
    const runId = `seeded-${index++}`;
    store.createRun({ id: runId, ticketId: 'seed', assignmentId: 'seed', title: 'seeded review history', source: 'review', kind: 'review', workspace: seed.workspace, run: 'seeded' });
    for (const call of seed.calls ?? []) {
      const base = { callId: call.callId, role: call.role, step: call.step ?? null, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: call.reasoningEffort ?? 'off' };
      store.appendEvent({ runId, stepId: 'review', attemptId: 'review', kind: 'review_call_started', payload: base });
      if (call.status === 'completed') {
        const usage = { inputTokens: call.inputTokens ?? 0, cacheReadTokens: call.cacheReadTokens ?? 0, cacheWriteTokens: 0, outputTokens: call.outputTokens ?? 0 };
        usage.totalTokens = usage.inputTokens + usage.cacheReadTokens + usage.outputTokens;
        store.appendEvent({ runId, stepId: 'review', attemptId: 'review', kind: 'review_call_completed', payload: { ...base, usage } });
      } else if (call.status === 'failed') {
        store.appendEvent({ runId, stepId: 'review', attemptId: 'review', kind: 'review_call_failed', payload: { ...base, usage: null } });
      }
    }
    for (const receipt of seed.receipts ?? []) {
      store.appendEvent({ runId, stepId: 'review', attemptId: 'review', kind: 'review_receipt', payload: receipt });
    }
  }
  const calls = [];
  const llm = { stream(options) {
    const prompt = options.messages[0].content[0].text;
    const call = { system: options.system, prompt, options };
    calls.push(call);
    const item = handler({ prompt, system: options.system, call, clock });
    return (async function* () {
      const resolved = await item;
      if (resolved?.error) throw resolved.error;
      if (typeof resolved?.text === 'string') yield { type: 'text-delta', index: 0, text: resolved.text };
      yield { type: 'usage', usage: resolved?.usage ?? { inputTokens: 100, cacheReadTokens: 1000, outputTokens: 500, totalTokens: 1600 } };
      yield { type: 'finish', reason: resolved?.finish ?? { kind: 'stop' } };
    })();
  } };
  let clock;
  const workspace = new ReviewWorkspace({ store, llm, countTokens: (text) => Math.ceil(String(text).length / 4), priceCatalog: price,
    now: () => now(), config: { previewTtlMs: 600000, pressureCooldownMs: 10, pressureMaxWaitMs: 500, ...config } });
  t.after(() => { workspace.close(); store.close(); scratch.remove(); });
  return { store, llm, calls, workspace };
}

test('scheduled review prices are estimated in CNY and change with the peak window; unpriced catalog stays unpriced', async (t) => {
  const peakClock = at('2026-12-16T10:00:00+08:00');
  const peakCatalog = new ReviewPriceCatalog({ now: () => peakClock });
  const peak = fixture(t, { price: peakCatalog, now: () => peakClock });
  const preview = await peak.workspace.preview({ workspace: 'pricing', run: 'peak', task, mode: 'solo' });
  const estimate = preview.choices.solo.estimated;
  assert.equal(estimate.cost.status, 'estimated');
  assert.equal(estimate.cost.currency, 'CNY');
  assert.equal(estimate.cost.window, 'peak');
  assert.equal(estimate.cost.priceId, 'usage-plugin:deepseek-v4-flash:peak');
  const expected = (estimate.inputTokens * 3 + estimate.outputTokens * 9) / 1e6;
  assert.ok(Math.abs(estimate.cost.amount - expected) < 1e-12);
  const confirmed = await peak.workspace.confirm({ ticket: preview.ticket, maxTurns: 1 });
  // usage: 100 uncached + 1000 cache-read + 500 output at peak rates.
  assert.equal(confirmed.receipt.cost.status, 'estimated');
  assert.equal(confirmed.receipt.cost.currency, 'CNY');
  assert.ok(Math.abs(confirmed.receipt.cost.amount - (100 * 3 + 1000 * 0.1 + 500 * 9) / 1e6) < 1e-15);
  assert.equal(confirmed.receipt.calls[0].cost.window, 'peak');

  const offClock = at('2026-12-16T20:00:00+08:00');
  const off = fixture(t, { price: new ReviewPriceCatalog({ now: () => offClock }), now: () => offClock });
  const offPreview = await off.workspace.preview({ workspace: 'pricing', run: 'off', task, mode: 'solo' });
  const offEstimate = offPreview.choices.solo.estimated;
  assert.equal(offEstimate.cost.window, 'off-peak');
  const offExpected = (offEstimate.inputTokens * 1.5 + offEstimate.outputTokens * 4.5) / 1e6;
  assert.ok(Math.abs(offEstimate.cost.amount - offExpected) < 1e-12);
  assert.ok(Math.abs(estimate.cost.amount / offEstimate.cost.amount - 2) < 1e-9, 'peak rates are exactly double off-peak here');

  const unpriced = fixture(t, { price: new Map() });
  const plan = await unpriced.workspace.preview({ workspace: 'pricing', run: 'none', task, mode: 'solo' });
  assert.equal(plan.choices.solo.estimated.cost.status, 'unpriced');
  const receipt = await unpriced.workspace.confirm({ ticket: plan.ticket, maxTurns: 1 });
  assert.equal(receipt.receipt.cost.status, 'unpriced');
  assert.equal(receipt.receipt.cost.amount, null);
});

test('a call that starts in peak and finishes off-peak is priced with the start-time window', async (t) => {
  let clock = at('2026-12-16T11:59:59+08:00');
  const { workspace, calls } = fixture(t, {
    price: new ReviewPriceCatalog({ now: () => clock }),
    now: () => clock,
    handler: () => {
      clock = at('2026-12-16T20:00:00+08:00');
      return { text: 'Finished after the peak window closed.' };
    },
  });
  const preview = await workspace.preview({ workspace: 'boundary', run: 'peak-start', task, mode: 'solo' });
  assert.equal(preview.choices.solo.estimated.cost.window, 'peak');
  const confirmed = await workspace.confirm({ ticket: preview.ticket, maxTurns: 1 });
  assert.equal(calls.length, 1);
  assert.equal(confirmed.receipt.calls[0].cost.window, 'peak');
  assert.equal(confirmed.receipt.calls[0].cost.priceId, 'usage-plugin:deepseek-v4-flash:peak');
  assert.ok(Math.abs(confirmed.receipt.cost.amount - (100 * 3 + 1000 * 0.1 + 500 * 9) / 1e6) < 1e-15);
});

const seededHistory = (workspace) => [
  { workspace, calls: [
    { callId: 's1', role: 'solo', status: 'completed', inputTokens: 1000, cacheReadTokens: 900, outputTokens: 1000 },
    { callId: 'r1', role: 'reader', step: 'L', status: 'completed', inputTokens: 800, cacheReadTokens: 100, outputTokens: 300 },
    { callId: 'r2', role: 'reader', step: 'R', status: 'completed', inputTokens: 800, cacheReadTokens: 100, outputTokens: 500 },
    { callId: 'm1', role: 'main', status: 'completed', inputTokens: 2000, cacheReadTokens: 0, outputTokens: 700 },
    { callId: 's-fail', role: 'solo', status: 'failed' },
  ], receipts: [
    { id: 'seed-receipt', mode: 'pair', deliverable: false },
  ] },
];

test('routing calibration uses workspace output/history, cache-hit share, failure attempts and pair rejection penalty', async (t) => {
  const workspaceId = 'calibrated';
  const { workspace } = fixture(t, { price: new Map([[key, PRICE]]), seeded: seededHistory(workspaceId), config: { defaultConcurrency: 2 } });
  const preview = await workspace.preview({ workspace: workspaceId, run: 'next', task, mode: 'auto' });
  assert.equal(preview.recommendedMode, 'solo', 'cold start for this task still prefers solo');
  const solo = preview.choices.solo.estimated;
  assert.equal(solo.samples, 1);
  assert.equal(solo.inputTokens > 0, true);
  // Workspace solo outputs: median of completed [1000] -> 1000 tokens.
  assert.equal(solo.outputTokens, 1000);
  assert.equal(solo.calibration.output, 'workspace');
  assert.ok(Math.abs(solo.calibration.cacheRatio - 900 / 1900) < 1e-12);
  // Solo failure rate: 1 failed of 2 started -> 2 expected attempts.
  assert.equal(solo.penalty.solo.failureRate, 0.5);
  assert.equal(solo.penalty.solo.expectedAttempts, 2);
  assert.equal(solo.penalty.multiplier, 2);
  const rawSolo = (solo.cost.uncachedInputTokens * PRICE.perMillion.cacheMiss +
    solo.cost.cachedInputTokens * PRICE.perMillion.cacheHit + solo.outputTokens * PRICE.perMillion.output) / 1e6;
  assert.ok(Math.abs(solo.cost.amount - rawSolo * 2) < 1e-12, 'expected solo spend includes the retry penalty');
  assert.equal(solo.cost.rawAmount, (await workspace.preview({ workspace: workspaceId, run: 'next2', task, mode: 'solo' })).choices.solo.estimated.cost.rawAmount);

  const pair = preview.choices.pair.estimated;
  // Reader output median over the workspace samples [300, 500] -> 400; main -> 700.
  assert.equal(pair.outputTokens, 400 * 2 + 700);
  assert.equal(pair.calibration.output.reader, 'workspace');
  assert.equal(pair.penalty.pairRejection.scope, 'workspace');
  assert.equal(pair.penalty.pairRejection.rejectionRate, 1);
  assert.equal(pair.penalty.multiplier, 4);
  assert.equal(pair.cost.status, 'estimated');
  assert.ok(pair.cost.amount > pair.cost.rawAmount, 'rejected pair history raises the expected cost');
  assert.ok(Math.abs(pair.cost.amount - pair.cost.rawAmount * 4) < 1e-9);
});

test('calibration prefers the matching reasoning profile and falls back to global samples for another workspace', async (t) => {
  const globalSeed = seededHistory('other-workspace');
  const scoped = fixture(t, { price: new Map([[key, PRICE]]), seeded: globalSeed });
  const other = await scoped.workspace.preview({ workspace: 'fresh-workspace', run: 'n', task, mode: 'solo' });
  assert.equal(other.choices.solo.estimated.samples, 1, 'global completed solo samples are used when the workspace has none');
  assert.equal(other.choices.solo.estimated.calibration.output, 'global');

  // A different reasoning effort must not reuse the off-mode output history.
  const high = new ReviewWorkspace({ store: scoped.store, llm: scoped.llm, countTokens: (text) => Math.ceil(String(text).length / 4),
    priceCatalog: new Map([[key, PRICE]]), config: { reasoningEffort: 'high', previewTtlMs: 600000 } });
  t.after(() => high.close());
  const plan = await high.preview({ workspace: 'fresh-workspace', run: 'high', task, mode: 'solo' });
  assert.equal(plan.choices.solo.estimated.samples, 0);
  assert.equal(plan.choices.solo.estimated.calibration.output, 'default');
  assert.equal(plan.choices.solo.estimated.penalty.solo.expectedAttempts, 1);
});
