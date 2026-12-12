import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { connect, failedTurnUsage } from './app-server.mjs';

const prefix = 'Current archive version';
const schema = { type: 'object', additionalProperties: false };
const model = 'gpt-6.2-sol', effort = 'high';
const first = { mode: 'inline', prefix, suffix: 'Question one', model, effort, schema };
test('failed follow-up counts only usage reconciled with the cumulative delta', () => {
  const prior = { input_tokens: 70, cached_input_tokens: 50, output_tokens: 12,
    reasoning_output_tokens: 10, cache_write_input_tokens: 0 };
  const stale = { inputTokens: 70, cachedInputTokens: 50, outputTokens: 12,
    reasoningOutputTokens: 10, cacheWriteInputTokens: 0 };
  assert.equal(failedTurnUsage({ last: stale, total: stale }, prior), undefined);
  assert.equal(failedTurnUsage({ last: stale, total: { ...stale, inputTokens: 139 } }, prior), undefined);
  const billed = { ...stale, inputTokens: 140, cachedInputTokens: 100, outputTokens: 24, reasoningOutputTokens: 20 };
  assert.deepEqual(failedTurnUsage({ last: stale, total: billed }, prior), prior);
  assert.deepEqual(failedTurnUsage({ last: stale, total: stale }), prior);
  assert.equal(failedTurnUsage({ last: stale }, prior), undefined);
});

const answer = '{"amount":42}';
const hash = text => createHash('sha256').update(text).digest('hex');
const checkpoint = { threadId: 'durable-thread', turnId: 'stored-turn', model,
  inputSha256: hash(prefix), outputSha256: hash(answer) };

function mockResume({ persistent = true, turn = checkpoint.turnId, userText = prefix,
  assistantText = answer, serverModel = model, priorTurns = [],
  storedStatus = 'completed', extraItems = [] } = {}) {
  const methods = [];
  const spawnProcess = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('finish', () => child.emit('close', 0));
    child.stdin.on('data', bytes => {
      const { id, method, params } = JSON.parse(bytes);
      methods.push(method);
      let result;
      if (method === 'thread/resume') {
        assert.equal(params.threadId, checkpoint.threadId);
        result = { thread: { id: params.threadId, ephemeral: false }, model: serverModel };
      } else if (method === 'thread/turns/list') {
        assert.deepEqual(params, { threadId: checkpoint.threadId, limit: priorTurns.length ? 32 : 1,
          sortDirection: 'desc', itemsView: 'full' });
        result = { data: [{ id: turn, status: storedStatus, items: [
          { type: 'userMessage', content: [{ type: 'text', text: userText }] },
          { type: 'agentMessage', text: assistantText }, ...extraItems,
        ] }, ...priorTurns] };
      } else {
        throw new Error(`Unexpected RPC ${method}`);
      }
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    });
    return child;
  };
  return { bridge: connect('.', { persistent, spawnProcess }), methods };
}

test('durable resume verifies the latest persisted input and completed answer', async () => {
  const { bridge, methods } = mockResume();
  try {
    assert.deepEqual(await bridge.resumeVerified(checkpoint), checkpoint);
    assert.deepEqual(methods, ['thread/resume', 'thread/turns/list']);
  } finally { await bridge.close(); }
});

test('an active checkpoint reads history without resuming the thread', async () => {
  const { bridge, methods } = mockResume({ priorTurns: [
    { status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Earlier evidence' }] }] },
  ] });
  try {
    const proof = await bridge.verifyActiveCheckpoint(checkpoint, { readInputs: true });
    assert.deepEqual(proof.inputSha256s, [checkpoint.inputSha256, hash('Earlier evidence')]);
    assert.deepEqual(methods, ['thread/turns/list']);
  } finally { await bridge.close(); }
});

test('active checkpoint rejects a changed latest turn and stops at compaction', async () => {
  const stale = mockResume({ turn: 'newer-turn', priorTurns: [{ status: 'completed', items: [] }] });
  try {
    await assert.rejects(stale.bridge.verifyActiveCheckpoint(checkpoint, { readInputs: true }), /stored last turn/u);
    assert.deepEqual(stale.methods, ['thread/turns/list']);
  } finally { await stale.bridge.close(); }
  const compacted = mockResume({ priorTurns: [
    { status: 'completed', items: [{ type: 'contextCompaction' }] },
    { status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Earlier evidence' }] }] },
  ] });
  try {
    const proof = await compacted.bridge.verifyActiveCheckpoint(checkpoint, { readInputs: true });
    assert.deepEqual(proof.inputSha256s, [checkpoint.inputSha256]);
    assert.deepEqual(compacted.methods, ['thread/turns/list']);
  } finally { await compacted.bridge.close(); }
});

test('a transcript before compaction is no longer proof that the seed is visible', async () => {
  const { bridge } = mockResume({ priorTurns: [
    { status: 'completed', items: [{ type: 'contextCompaction' }] },
    { status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Earlier evidence' }] }] },
  ] });
  try {
    const proof = await bridge.resumeVerified(checkpoint, { readInputs: true });
    assert.deepEqual(proof.inputSha256s, [checkpoint.inputSha256]);
  } finally { await bridge.close(); }
});

test('stale or changed checkpoints cannot authorize reuse of omitted text', async () => {
  for (const [options, error] of [
    [{ turn: 'later-turn' }, /stored last turn/u],
    [{ userText: 'different input' }, /did not match/u],
    [{ assistantText: 'changed answer' }, /did not match/u],
    [{ serverModel: 'different-model' }, /model differs/u],
  ]) {
    const { bridge } = mockResume(options);
    try { await assert.rejects(bridge.resumeVerified(checkpoint), error); }
    finally { await bridge.close(); }
  }
});

test('ephemeral callers cannot request a durable resume', async () => {
  const { bridge, methods } = mockResume({ persistent: false });
  try {
    await assert.rejects(bridge.resumeVerified(checkpoint), /complete durable checkpoint/u);
    assert.deepEqual(methods, []);
  } finally { await bridge.close(); }
});

test('opt-in failure lookup requires a matching terminal turn and never returns partial output', async () => {
  for (const [options, expected] of [
    [{ storedStatus: 'failed' }, 'failed'],
    [{ storedStatus: 'interrupted' }, 'interrupted'],
    [{ storedStatus: 'inProgress' }],
    [{ storedStatus: 'failed', turn: 'newer' }],
    [{ storedStatus: 'failed', userText: 'different' }],
    [{ storedStatus: 'failed', serverModel: 'different' }],
    [{ storedStatus: 'failed', extraItems: [{ type: 'commandExecution' }] }],
  ]) {
    const { bridge, methods } = mockResume(options);
    try {
      assert.equal(await bridge.inspectAcceptedTurn(checkpoint), undefined);
      const result = await bridge.inspectAcceptedTurn(checkpoint, { includeFailure: true });
      assert.deepEqual(result, expected ? {
        threadId: checkpoint.threadId, turnId: checkpoint.turnId, inputSha256: checkpoint.inputSha256, status: expected,
      } : undefined);
      assert.ok(methods.every(method => ['thread/resume', 'thread/turns/list'].includes(method)));
    } finally { await bridge.close(); }
  }
});

function mockComplete({ delay = null, status = 'completed', output = true, terminal = true, persistent = false,
  storedInput = first.prefix + first.suffix, storedTurn = 'step1', methods = [], lateOutput } = {}) {
  const spawnProcess = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.killed = true; child.stdin.end(); };
    child.stdin.on('finish', () => child.emit('close', 0));
    const send = event => child.stdout.write(JSON.stringify(event) + '\n');
    const threadId = 't1', turnId = 'step1';
    child.stdin.on('data', bytes => {
      const { id, method, params } = JSON.parse(bytes);
      methods.push(method);
      if (method === 'thread/start') send({ id, result: { thread: { id: threadId, ephemeral: !persistent } } });
      else if (method === 'turn/start') {
        send({ id, result: { turn: { id: turnId } } });
        if (output) send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: answer } } });
        if (lateOutput) setTimeout(() => send({ method: 'item/completed',
          params: { threadId, turnId, item: { type: 'agentMessage', text: lateOutput } } }), 100);
        if (terminal) send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
        if (delay !== null) setTimeout(() => {
          const counters = { inputTokens: 140, cachedInputTokens: 50, outputTokens: 12, reasoningOutputTokens: 3 };
          send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId,
            tokenUsage: { last: counters, total: counters } } });
        }, delay);
      } else if (method === 'thread/turns/list') {
        assert.deepEqual(params, { threadId, limit: 1, sortDirection: 'desc', itemsView: 'full' });
        send({ id, result: { data: [{ id: storedTurn, status: 'completed', items: [
          { type: 'userMessage', content: [{ type: 'text', text: storedInput }] },
          { type: 'agentMessage', text: answer },
        ] }] } });
      } else assert.fail(method);
    });
    return child;
  };
  return connect('.', { spawnProcess, persistent, turnTimeout: 220 });
}

test('verified completed turns preserve output when only token notifications are absent', async () => {
  for (const allowUnmeteredCompletion of [false, true]) {
    const bridge = mockComplete();
    try {
      const call = bridge.run(first, [], undefined, { allowUnmeteredCompletion });
      if (!allowUnmeteredCompletion) await assert.rejects(call, /complete Codex turn and usage/u);
      else {
        const result = await call;
        assert.equal(result.message, answer);
        assert.equal(result.turnId, 'step1');
        assert.equal(result.usage, null);
        assert.equal(result.total_delta_matches, undefined);
        assert.equal(bridge.usable, true);
      }
    } finally { await bridge.close(); }
  }
});

test('the metering grace captures a late receipt and does not accept failed or empty turns', async () => {
  for (const fixture of [{ delay: 10 }, { status: 'failed' }, { output: false }]) {
    const bridge = mockComplete(fixture);
    try {
      const call = bridge.run(first, [], undefined, { allowUnmeteredCompletion: true });
      if (fixture.delay) assert.equal((await call).usage.cached_input_tokens, 50);
      else await assert.rejects(call, fixture.output === false ? /complete Codex turn/u : /status failed/u);
    } finally { await bridge.close(); }
  }
});

test('one verified stored completion covers a missing terminal or final answer', async () => {
  for (const missing of [{ terminal: false }, { output: false }]) {
    const methods = [], events = [];
    const bridge = mockComplete({ ...missing, persistent: true, delay: 4, methods });
    try {
      const result = await bridge.run(first, events, undefined, { allowUnmeteredCompletion: true });
      assert.equal(result.message, answer);
      assert.equal(result.completion_source, 'stored_turn');
      assert.deepEqual(methods, ['thread/start', 'turn/start', 'thread/turns/list']);
      assert.deepEqual(events.find(event => event.method === 'continuation/recoveredCompletion').params, {
        threadId: 't1', turnId: 'step1', status: 'completed',
        inputSha256: hash(first.prefix + first.suffix), outputSha256: hash(answer),
      });
    } finally { await bridge.close(); }
  }
});

test('a stale checkpoint, different input or ephemeral gap leaves the original turn pending', async () => {
  for (const fixture of [{ persistent: true, storedTurn: 'other-turn' }, { persistent: true, storedInput: 'other' }, {}]) {
    const methods = [], events = [];
    const bridge = mockComplete({ ...fixture, terminal: false, delay: 4, methods });
    try {
      await assert.rejects(bridge.run(first, events, undefined, { allowUnmeteredCompletion: true }),
        error => error.pendingTurn?.turnId === 'step1' && error.pendingTurn?.inputSha256 === hash(first.prefix + first.suffix));
      assert.equal(methods.filter(name => name === 'turn/start').length, 1);
      assert.equal(methods.includes('thread/turns/list'), !!fixture.persistent);
      assert.equal(events.some(event => event.method === 'continuation/recoveredCompletion'), false);
    } finally { await bridge.close(); }
  }
});

test('a conflicting late stream reply cannot overwrite an already recovered answer', async () => {
  const bridge = mockComplete({ output: false, persistent: true, lateOutput: '{"amount":41}' });
  try {
    await assert.rejects(bridge.run(first, [], undefined, { allowUnmeteredCompletion: true }),
      error => /Stored and streamed coordinator answers differ/u.test(error.message) && error.pendingTurn?.turnId === 'step1');
  } finally { await bridge.close(); }
});
