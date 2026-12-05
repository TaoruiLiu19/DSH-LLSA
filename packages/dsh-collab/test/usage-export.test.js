import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationManager } from '../src/manager.js';
import { CollaborationStore } from '../src/store.js';
import { MoneyBudget } from '../src/money-budget.js';
import { captureUsagePricing, usagePriceCatalog } from '../src/cost.js';

test('usage export joins persisted calls once, uses historic prices, and omits arbitrary stored payload', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'llsa-usage-'));
  const store = new CollaborationStore({ stateDir });
  t.after(() => { store.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const runId = 'r';
  for (const id of [runId, 'other']) store.createRun({ id, ticketId: id, assignmentId: 'local', title: 'private task', rootSessionId: id, source: 'dsh' });
  const price = { id: 'historical', currency: 'USD', provider: 'fixture', model: 'm', source: 'test',
    perMillion: { cacheHit: 1, cacheMiss: 2, cacheWrite: 3, output: 4 }, ignored: 'private price metadata' };
  const policy = { id: 'ledger', currency: 'USD', prices: [price], maxCost: 1, maxRunCost: 1, maxBranchCost: 1 };
  const accounting = new MoneyBudget(store, policy);
  const provider = { provider: 'fixture', model: 'm' };
  for (const callId of ['complete', 'partial', 'missing', 'unpriced', 'bad']) {
    store.recordRequest({ runId, callId, ...provider, messages: ['private prompt'], agentId: 'worker' });
    if (callId !== 'unpriced') accounting.reserve({ runId, callId, ...provider, estimatedInputTokens: 100, maxOutputTokens: 20 });
  }
  const usage = { ...provider, runId, inputTokens: 100, cachedInputTokens: 0, uncachedInputTokens: 80,
    cacheWriteTokens: 20, outputTokens: 10, measurement: 'provider_reported', usageStatus: 'reported' };
  store.recordUsage({ ...usage, callId: 'complete', providerRequestId: 'receipt-id', cost: 0.001, currency: 'EUR', reply: 'private response' });
  store.recordUsage({ ...usage, callId: 'partial', cachedInputTokens: null, outputTokens: null });
  store.recordUsage({ ...usage, callId: 'unpriced' });
  store.recordUsage({ ...usage, callId: 'bad', inputTokens: 101 });
  store.recordUsage({ ...usage, runId: 'other', callId: 'exclude' });
  const manager = new CollaborationManager({ store, moneyPolicy: { ...policy, prices: [{ ...price, perMillion: { ...price.perMillion, output: 9 } }] } });
  const exported = manager.exportRunUsage(runId);
  const [complete, partial, missing, unpriced, bad] = exported.calls;
  assert.deepEqual(exported.calls.map(call => call.callId), ['complete', 'partial', 'missing', 'unpriced', 'bad']);
  assert.equal(complete.usageReceipt.providerRequestId, 'receipt-id');
  assert.equal(complete.usageReceipt.cachedInputTokens, 0);
  assert.equal(complete.usageReceipt.cost, 0.001);
  assert.equal(complete.usageReceipt.currency, 'EUR');
  assert.equal(complete.priceSnapshot.perMillion.output, 4);
  assert.equal(complete.pricingBasis, 'money_reservation');
  assert.equal(complete.estimate.status, 'estimated');
  assert.equal(complete.estimate.components.cacheWriteTokens, 60 / 1e6);
  assert.ok(Math.abs(complete.estimate.amount - 260 / 1e6) < 1e-12);
  assert.equal(partial.estimate.status, 'partial');
  assert.equal(partial.estimate.components.cachedInputTokens, null);
  assert.equal(partial.estimate.amount, null);
  assert.equal(missing.usageStatus, 'missing');
  assert.equal(missing.usageReceipt, null);
  assert.equal(missing.estimate.status, 'partial');
  assert.equal(unpriced.priceSnapshot, null);
  assert.equal(unpriced.estimate.status, 'unpriced');
  assert.equal(bad.estimate.reason, 'invalid_receipt_or_price');
  assert.doesNotMatch(JSON.stringify(exported), /private|exclude/);
  assert.throws(() => manager.exportRunUsage('absent'), { code: 'RUN_NOT_FOUND' });
});

test('usage prices persist without budget enforcement and only a trusted loopback route supplies the zero rate', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'llsa-usage-prices-'));
  let store = new CollaborationStore({ stateDir });
  t.after(() => { store.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const runId = 'run';
  store.createRun({ id: runId, ticketId: 'ticket', assignmentId: 'assignment' });
  const publishedPrice = { id: 'rate-at-dispatch', currency: 'USD', provider: 'fixture', model: 'paid',
    source: 'fixture rate', perMillion: { cacheHit: 1, cacheMiss: 2, cacheWrite: 3, output: 4 } };
  const rates = usagePriceCatalog({ prices: [publishedPrice], maxCost: 0 });
  const localProvider = 'llsa-local-child';
  const calls = [
    { callId: 'paid', provider: 'fixture', model: 'paid', trustedLoopback: false },
    { callId: 'local', provider: localProvider, model: 'local', trustedLoopback: true },
    { callId: 'local-no-usage', provider: localProvider, model: 'local', trustedLoopback: true },
    { callId: 'untrusted', provider: localProvider, model: 'local', trustedLoopback: false },
  ];
  const manager = new CollaborationManager({ store });
  manager.bindRoot('root', { runId, ticketId: 'ticket', assignmentId: 'assignment' });
  const usage = { inputTokens: 100, outputTokens: 40, cachedInputTokens: 80, uncachedInputTokens: 20, cacheWriteTokens: 0 };
  publishedPrice.perMillion.output = 30;
  for (const { callId, provider, model, trustedLoopback } of calls) {
    manager.reserveCall('root', callId, 140, { provider, model });
    store.recordRequest({ callId, runId, provider, model, usagePricing: captureUsagePricing(rates, provider, model, trustedLoopback) });
    if (callId !== 'local-no-usage') store.recordUsage({ runId, callId, provider, model, ...usage });
  }
  assert.deepEqual(store.eventsByKind(runId, 'money_reserved'), []);
  assert.equal(manager.describeRun(runId).moneyBudget.enabled, false);
  store.close();
  store = new CollaborationStore({ stateDir });
  const [paid, local, missing, untrusted] = new CollaborationManager({ store }).exportRunUsage(runId).calls;
  assert.equal(paid.pricingBasis, 'configured_usage_rates');
  assert.equal(paid.priceSnapshot.perMillion.output, 4);
  assert.equal(paid.estimate.status, 'estimated');
  assert.equal(local.pricingBasis, 'registered_loopback_route');
  assert.equal(local.estimate.amount, 0);
  assert.equal(local.usageReceipt.outputTokens, 40);
  assert.equal(missing.pricingBasis, 'registered_loopback_route');
  assert.equal(missing.usageReceipt, null);
  assert.equal(missing.estimate.status, 'partial');
  assert.equal(untrusted.pricingBasis, null);
  assert.equal(untrusted.estimate.status, 'unpriced');
  assert.throws(() => usagePriceCatalog([publishedPrice, publishedPrice]), /Duplicate usage prices/);
  assert.throws(() => usagePriceCatalog([{ ...publishedPrice, perMillion: {} }]), /Missing or invalid price/);
});
