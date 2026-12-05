import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationStore } from '../src/store.js';
import { cacheRequestSettings, observeCacheReadDrop } from '../src/cache-read-audit.js';

test('compares scoped requests in dispatch order without exposing their text', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'llsa-cache-read-'));
  const store = new CollaborationStore({ stateDir });
  t.after(() => { store.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const { id: runId } = store.createRun({ ticketId: 'ticket', assignmentId: 'assignment' });
  const defaultScope = { runId, agentId: 'worker', attemptId: 'root', purpose: 'agent', provider: 'provider', model: 'model' };
  const message = { role: 'user', content: 'fixture material' };
  const first = { name: 'first' }, second = { name: 'second' };
  function dispatch(callId, { messages = [message], tools = [first, second], settings = {}, ...scope } = {}) {
    const { id: artifactRef } = store.putArtifact(JSON.stringify({ system: 'policy', messages, tools,
      cacheSettings: cacheRequestSettings(settings) }), { mediaType: 'application/json' });
    return store.recordRequest({ ...defaultScope, ...scope, callId, artifactRef,
      observableScope: 'host-visible-request-minus-reasoning' });
  }
  function report(request, cachedInputTokens, account = 'default') {
    const receipt = store.recordUsage({ ...request, account, inputTokens: 3000, cachedInputTokens, measurement: 'provider_reported',
      usageStatus: cachedInputTokens === null ? 'unknown_stream_incomplete' : 'reported' });
    observeCacheReadDrop(store, receipt);
    return receipt;
  }
  const warm = dispatch('warm', { settings: { reasoningEffort: 'high' } });
  const zero = dispatch('zero', { messages: [message, { role: 'user', content: 'next step' }], tools: [second, first] });
  report(zero, 0);
  assert.deepEqual(store.eventsByKind(runId, 'cache_read_drop'), []);
  report(warm, 2048);
  observeCacheReadDrop(store, report(zero, 0));
  report(dispatch('unknown'), null);
  report(dispatch('after-unknown'), 0);
  const nextWarm = dispatch('new-warm');
  const reduced = dispatch('reduced');
  report(reduced, 640);
  assert.equal(store.eventsByKind(runId, 'cache_read_drop').length, 1);
  report(nextWarm, 2600);
  report(reduced, 640);
  report(dispatch('different-attempt', { attemptId: 'retry' }), 0);
  report(dispatch('different-account'), 0, 'other');
  const [event, partial, ...other] = store.eventsByKind(runId, 'cache_read_drop');
  assert.deepEqual(other, []);
  assert.equal(event.payload.previousCallId, 'warm');
  assert.equal(event.payload.callId, 'zero');
  assert.equal(event.payload.reductionKind, 'to_zero');
  assert.equal(event.payload.cacheReadTokensLost, 2048);
  assert.equal(event.payload.hostComparison.previousMessagesArePrefix, true);
  assert.equal(event.payload.hostComparison.sameToolDefinitions, true);
  assert.equal(event.payload.hostComparison.toolOrderChanged, true);
  assert.equal(event.payload.hostComparison.sameReasoningEffort, false);
  assert.equal(partial.payload.previousCallId, 'new-warm');
  assert.equal(partial.payload.callId, 'reduced');
  assert.equal(partial.payload.reductionKind, 'partial');
  assert.equal(partial.payload.previousInputTokens, 3000);
  assert.equal(partial.payload.cacheReadTokensLost, 1960);
  assert.doesNotMatch(JSON.stringify(event), /fixture material|next step|first|second/);
});
