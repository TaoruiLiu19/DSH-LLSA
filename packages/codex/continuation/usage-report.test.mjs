import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeUsage } from './usage-report.mjs';

const prices = { model: { currency: 'USD', source: 'test rate', input: 2, cachedInput: 0.1, output: 10 } };
const receipt = (id, usage, extra = {}) => ({
  id, model: 'model', status: 'completed', turn_started: true, mode: 'followup',
  threadId: 'thread', turnId: id, usage, ...extra,
});

test('attributes estimated input, cache and output per physical turn', () => {
  const report = summarizeUsage([
    receipt('a', { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 20, cache_write_input_tokens: 0 }),
    receipt('b', { input_tokens: 200, cached_input_tokens: 0, output_tokens: 10, cache_write_input_tokens: 0 }),
  ], prices);
  assert.equal(report.rows[0].usage.uncached, 400);
  assert.equal(report.rows[0].threadId, 'thread');
  assert.equal(report.rows[0].mode, 'followup');
  assert.ok(Math.abs(report.rows[0].estimate.amount - 0.00106) < 1e-12);
  assert.equal(report.totals.model.input, 1200);
  assert.equal(report.totals.model.cached, 600);
  assert.ok(Math.abs(report.totals.model.amount - 0.00156) < 1e-12);
  assert.equal(report.measurement, 'usage_based_estimate_not_bill');
});

test('preserves unknown, unpriced and failed usage without claiming complete cost', () => {
  const report = summarizeUsage([
    receipt('ok', { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 20, cache_write_input_tokens: 0 }),
    receipt('failed', null, { status: 'error' }),
    receipt('recovered', null, { status: 'completed', turn_started: false, completion_source: 'durable_history' }),
    receipt('preflight', null, { status: 'rejected', turn_started: false }),
  ], prices);
  assert.equal(report.totals.model.calls, 3);
  assert.equal(report.totals.model.partial, 2);
  assert.equal(report.totals.model.notStarted, 1);
  assert.equal(report.totals.model.amount, null);
  assert.equal(report.totals.model.knownAmount, 0.0022);
  assert.equal(summarizeUsage([receipt('ok', { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 })]).rows[0].estimate.status, 'unpriced');
});

test('cache-write uncertainty remains partial and known components stay visible', () => {
  const missing = receipt('missing', { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 20 });
  const normalizedNull = receipt('null', { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 20, cache_write_input_tokens: null });
  const write = receipt('write', { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 20, cache_write_input_tokens: 100 });
  const report = summarizeUsage([missing, write], prices);
  assert.equal(report.rows[0].estimate.status, 'partial');
  assert.equal(report.rows[0].estimate.components.uncachedInput, null);
  assert.equal(summarizeUsage([normalizedNull], prices).rows[0].estimate.status, 'partial');
  assert.equal(report.rows[1].estimate.status, 'partial');
  assert.equal(report.rows[1].estimate.components.uncachedInput, 0.0008);
  const withRate = summarizeUsage([write], { model: { ...prices.model, cacheWrite: 3 } });
  assert.equal(withRate.rows[0].estimate.status, 'estimated');
  assert.equal(withRate.rows[0].estimate.amount, 0.00135);
});

test('rejects invalid receipts, duplicate calls, and replay-only entries', () => {
  const usage = { input_tokens: 100, cached_input_tokens: 101, output_tokens: 1 };
  assert.throws(() => summarizeUsage([receipt('x', usage)], prices), /Invalid input/);
  const good = receipt('x', { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 });
  assert.throws(() => summarizeUsage([good, good], prices), /Duplicate started request/);
  assert.throws(() => summarizeUsage([{ ...good, replayed: true }], prices), /Replay receipts/);
  assert.throws(() => summarizeUsage([good], { model: { ...prices.model, input: -1 } }), /Invalid price snapshot/);
});

test('applies long-context prices per request only above the configured threshold', () => {
  const longPrices = { model: { ...prices.model, longInputThreshold: 272000,
    longInputMultiplier: 2, longOutputMultiplier: 1.5 } };
  const report = summarizeUsage([
    receipt('boundary', { input_tokens: 272000, cached_input_tokens: 200000, output_tokens: 100, cache_write_input_tokens: 0 }),
    receipt('long', { input_tokens: 272001, cached_input_tokens: 200000, output_tokens: 100, cache_write_input_tokens: 0 }),
  ], longPrices);
  assert.equal(report.rows[0].estimate.longContext, false);
  assert.equal(report.rows[1].estimate.longContext, true);
  assert.ok(Math.abs(report.rows[0].estimate.amount - 0.165) < 1e-12);
  assert.ok(Math.abs(report.rows[1].estimate.amount - 0.329504) < 1e-12);
  assert.ok(Math.abs(report.totals.model.amount - 0.494504) < 1e-12);
  assert.throws(() => summarizeUsage([], { model: { ...prices.model, longInputThreshold: 272000 } }),
    /Invalid price snapshot/);
});
