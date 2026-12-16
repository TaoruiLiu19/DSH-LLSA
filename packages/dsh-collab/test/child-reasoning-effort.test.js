import test from 'node:test';
import assert from 'node:assert/strict';
import { createDshBackend } from '../src/dsh-adapter.js';

function fixture(options) {
  let seen;
  const subagents = { startActivation(request) { seen = request; return { childId: request.childId }; } };
  const parent = { ctx: { get: (name) => name === 'subagents' ? subagents : undefined }, session: { header: { cwd: 'C:/work' } } };
  const backend = createDshBackend({ llm: { registerAdapter() {} }, subagents }, {}, options);
  return { backend, parent, request: () => seen };
}

test('paid children can lower reasoning effort on the same inherited model without changing provider/model', async () => {
  const { backend, parent, request } = fixture({ childReasoningEffort: 'off' });
  await backend.start({ parent, childId: 'child-1', prompt: 'extract', label: 'leaf', maxOutputTokens: 4096, paid: true });
  const options = request().agentOptions;
  assert.equal(options.reasoningEffort, 'off');
  assert.equal(options.maxTokens, 4096);
  assert.equal('provider' in options, false, 'provider stays inherited from the parent model');
  assert.equal('model' in options, false, 'model stays inherited from the parent model');
  assert.equal(request().childId, 'child-1');
});

test('without childReasoningEffort a paid child keeps the original inherited route options', async () => {
  const { backend, parent, request } = fixture({});
  await backend.start({ parent, childId: 'child-2', prompt: 'extract', label: 'leaf', maxOutputTokens: 2048, paid: true });
  assert.deepEqual(request().agentOptions, { maxTokens: 2048 });
  assert.equal('reasoningEffort' in request().agentOptions, false);
});
