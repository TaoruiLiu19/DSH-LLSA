import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

import { openCoordinatorSession } from './coordinator-session.mjs';
import { CoordinatorRequestLog } from './request-log.mjs';

const prefix = 'Original text for evidence version 1\n';
const schema = { type: 'object', additionalProperties: false };
const first = { id: 'first', scope: 'trial-v1', prefix, suffix: 'Initial work', schema };
const next = { ...first, id: 'next', prior_key: first.id, suffix: 'Additional question' };
const hash = value => createHash('sha256').update(value).digest('hex');
const usage = { input_tokens: 1234, cached_input_tokens: 1012, output_tokens: 12, reasoning_output_tokens: 0 };

async function makeSession(t) {
  const temp = resolve(tmpdir());
  const directory = await mkdtemp(join(temp, 'leanlink-session-'));
  const calls = [];
  const brokers = [];
  const session = await openCoordinatorSession(directory, { connectBroker() {
    const broker = {
      usable: true,
      async initialize() {},
      async close() { this.usable = false; },
      async run(request, events, previous) {
        calls.push({ request, previous });
        const threadId = previous?.threadId ?? `thread-${calls.length}`;
        events.push({ method: 'turn/start', params: { threadId } });
        if (request.suffix === 'Model failure') {
          throw Object.assign(new Error('A provider failure after the turn started'), { usage });
        }
        if (request.suffix === 'Awaiting terminal') {
          throw Object.assign(new Error('Missing completion'), { pendingTurn: { threadId, turnId: 'awaited-turn' } });
        }
        return { threadId, turnId: `turn-${calls.length}`, usage, message: '{}', total_delta_matches: !!previous };
      },
    };
    brokers.push(broker);
    return broker;
  } });
  t.after(async () => {
    try {
      await session.close();
    } finally {
      assert.equal(dirname(resolve(directory)), temp);
      await rm(directory, { recursive: true });
    }
  });
  return { session, brokers, calls, directory };
}

async function records(file) {
  return (await readFile(file, 'utf8')).trimEnd().split('\n').map(row => JSON.parse(row));
}

test('successively reuses the same live thread and sends only the suffix', async t => {
  const { session, brokers, calls, directory } = await makeSession(t);
  const initial = await session.submit(first);
  const continued = await session.submit(next);
  const third = await session.submit({ ...next, id: 'third', prior_key: 'next' });
  assert.equal(initial.status, 'completed');
  assert.equal(continued.threadId, initial.threadId);
  assert.equal(third.threadId, initial.threadId);
  assert.equal(continued.total_delta_matches, true);
  assert.equal(brokers.length, 1);
  assert.deepEqual(calls.map(({ request }) => request.prefix), [prefix, '', '']);
  assert.deepEqual(calls.map(({ previous }) => previous?.turnId), [undefined, initial.turnId, continued.turnId]);

  const trace = await records(join(directory, 'next.jsonl'));
  assert.equal(trace[0].params.scopeSha256, hash(first.scope));
  assert.equal(trace[0].params.prefixSha256, hash(''));
  assert.equal(trace[0].params.evidenceSha256, hash(prefix));
  assert.equal(trace[0].params.userSha256, hash(next.suffix));
  assert.deepEqual(trace.at(-1).params.usage, usage);
  assert.deepEqual((await records(join(directory, 'requests.jsonl'))).map(({ id }) => id), ['first', 'next', 'third']);
});

test('rejects changed evidence, schema, scope and outdated keys before provider work', async t => {
  const { session, calls, brokers, directory } = await makeSession(t);
  assert.equal((await session.submit(next)).status, 'rejected');
  assert.equal(brokers.length, 0);
  await session.submit(first);
  for (const update of [
    { id: 'wrong-prefix', prefix: 'Evidence version 2' },
    { id: 'wrong-schema', schema: { ...schema, additionalProperties: true } },
    { id: 'wrong-scope', scope: 'trial-v2' },
  ]) {
    const result = await session.submit({ ...next, ...update });
    assert.equal(result.status, 'rejected');
    assert.equal(result.turn_started, false);
    assert.equal((await records(join(directory, `${update.id}.jsonl`))).length, 2);
  }
  const freshKey = await session.submit({ ...next, id: 'fresh-key' });
  assert.equal(freshKey.status, 'completed');
  assert.equal((await session.submit({ ...next, id: 'outdated' })).status, 'rejected');
  assert.equal(calls.length, 2);
});

test('keeps a failed turn receipt and refuses further continuation from the affected thread', async t => {
  const { session, calls } = await makeSession(t);
  await session.submit(first);
  const failure = await session.submit({ ...next, suffix: 'Model failure' });
  assert.equal(failure.status, 'error');
  assert.equal(failure.turn_started, true);
  assert.deepEqual(failure.usage, usage);
  assert.equal((await session.submit({ ...next, id: 'retry-old' })).status, 'rejected');
  assert.equal(calls.length, 2);
  const newScope = await session.submit({ ...first, id: 'retry-new', scope: 'trial-v2', prefix: 'Evidence version 2' });
  assert.equal(newScope.status, 'completed');
  assert.equal(calls.at(-1).request.mode, 'inline');
});

test('replacement of an exited broker does not revive prior thread IDs', async t => {
  const { session, calls, brokers } = await makeSession(t);
  await session.submit(first);
  brokers[0].usable = false;
  assert.equal((await session.submit(next)).status, 'rejected');
  assert.equal(calls.length, 1);
  const replacement = await session.submit({ ...first, id: 'replacement' });
  assert.equal(replacement.status, 'completed');
  assert.equal(brokers.length, 2);
  assert.equal((await session.submit({ ...next, id: 'stale-key' })).status, 'rejected');
  assert.equal(calls.length, 2);
});

test('a pending turn reserves its scope without dispatching a replacement', async t => {
  const { session, calls } = await makeSession(t);
  await session.submit(first);
  const pending = await session.submit({ ...next, suffix: 'Awaiting terminal' });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.pending_request_id, next.id);
  const repeat = await session.submit({ ...first, id: 'retry-fresh' });
  assert.equal(repeat.status, 'pending');
  assert.equal(repeat.turn_started, false);
  assert.equal(repeat.pending_request_id, next.id);
  assert.equal(calls.length, 2);
  const independent = await session.submit({ ...first, id: 'independent', scope: 'independent' });
  assert.equal(independent.status, 'completed');
});

test('rejects nonportable filenames and never overwrites a request trace', async t => {
  const { session, calls, directory } = await makeSession(t);
  for (const id of ['requests', 'nul', 'FIRST', '../outside']) {
    assert.equal((await session.submit({ ...first, id })).status, 'rejected');
  }
  assert.equal(calls.length, 0);
  await session.submit(first);
  const file = join(directory, 'first.jsonl');
  const trace = await readFile(file, 'utf8');
  assert.equal((await session.submit(first)).status, 'rejected');
  assert.equal(await readFile(file, 'utf8'), trace);
  await assert.rejects(openCoordinatorSession(directory), { code: 'EEXIST' });
  await assert.rejects(openCoordinatorSession(directory, { durable: true }), /fresh directory/);
});

async function durableFixture(t) {
  const temp = resolve(tmpdir());
  const directory = await mkdtemp(join(temp, 'leanlink-durable-'));
  const state = { runs: [], reads: [], resumes: [], activeChecks: [], turns: new Map(), omittedSeed: false, omittedInput: null };
  let session;
  t.after(async () => {
    await session?.close();
    assert.equal(dirname(resolve(directory)), temp);
    await rm(directory, { recursive: true });
  });
  async function restart(options = {}) {
    await session?.close();
    session = await openCoordinatorSession(directory, { ...options, durable: true, connectBroker: () => ({
      async initialize() {},
      async close() {},
      async run(request, events, previous, { onAccepted }) {
        const turnId = `turn-${state.runs.length + 1}`;
        const threadId = previous?.threadId ?? `thread-${turnId}`;
        const message = JSON.stringify({ turnId });
        const accepted = { threadId, turnId, model: request.model, effort: request.effort,
          inputSha256: hash(request.prefix + request.suffix) };
        state.runs.push({ ...request, threadId, turnId });
        events.push({ method: 'turn/start', params: { threadId } });
        if (request.suffix !== 'No accepted ID') await onAccepted(accepted);
        const proof = { ...accepted, message, outputSha256: hash(message), status: 'completed' };
        state.turns.set(turnId, proof);
        if (['failed', 'interrupted', 'inProgress'].includes(request.suffix)) {
          state.turns.set(turnId, { ...accepted, status: request.suffix });
          throw new Error('Transport closed');
        }
        if (request.suffix === 'Lost reply' || request.suffix.endsWith('\nCurrent request:\nLost reply') ||
            request.suffix === 'No accepted ID') {
          throw new Error('Transport closed');
        }
        if (request.suffix === 'Contradictory reply') {
          throw Object.assign(new Error('Contradiction'), { recoveryBlocked: true });
        }
        if (request.suffix === 'Different saved reply') {
          throw Object.assign(new Error('Transport closed'), { seenAnswerSha256: hash('different') });
        }
        return { threadId, turnId, usage, message };
      },
      async inspectAcceptedTurn(accepted, options) {
        assert.equal(options.includeFailure, true);
        state.reads.push(accepted.turnId);
        return state.turns.get(accepted.turnId);
      },
      async resumeVerified(parent, options) {
        assert.equal(options.readInputs, true);
        assert.equal(parent.outputSha256, state.turns.get(parent.turnId).outputSha256);
        state.resumes.push(parent.turnId);
        return { ...parent, inputSha256s: state.omittedSeed ? [] : state.runs
          .filter(call => call.threadId === parent.threadId).map(call => hash(call.prefix + call.suffix))
          .filter(input => input !== state.omittedInput) };
      },
      async verifyActiveCheckpoint(parent, options) {
        assert.equal(options.readInputs, true);
        assert.equal(parent.outputSha256, state.turns.get(parent.turnId).outputSha256);
        state.activeChecks.push(parent.turnId);
        return { ...parent, inputSha256s: state.omittedSeed ? [] : state.runs
          .filter(call => call.threadId === parent.threadId).map(call => hash(call.prefix + call.suffix))
          .filter(input => input !== state.omittedInput) };
      },
    }) });
    return session;
  }
  return { state, directory, restart };
}

test('durable dynamic evidence binds the exact input and survives restart', async t => {
  const { state, directory, restart } = await durableFixture(t);
  let session = await restart();
  const initial = await session.submit(first);
  const dynamic = { ...next, id: 'with-evidence', evidence_append: 'A newly approved invoice: 42' };
  const added = await session.submit(dynamic);
  assert.equal(added.status, 'completed');
  assert.deepEqual(state.activeChecks, [initial.turnId]);
  assert.deepEqual(state.resumes, []);
  assert.equal(added.threadId, initial.threadId);
  assert.equal(added.appendedEvidenceSha256, hash(dynamic.evidence_append));
  assert.deepEqual(added.evidenceInputSha256s, [added.inputSha256]);
  assert.match(state.runs[1].suffix, /A newly approved invoice: 42/);
  const trace = await records(join(directory, 'with-evidence.jsonl'));
  assert.equal(trace[0].params.appendedEvidenceSha256, hash(dynamic.evidence_append));
  const timings = trace.filter(event => event.method === 'continuation/stageTiming').map(event => event.params);
  assert.deepEqual(timings.map(entry => entry.stage), ['connect', 'read_checkpoint', 'model_turn']);
  assert.ok(timings.every(entry => Number.isSafeInteger(entry.elapsedMs) && entry.elapsedMs >= 0 && entry.succeeded));
  session = await restart();
  const replay = await session.submit({ ...dynamic, replay_only: true });
  assert.equal(replay.status, 'completed');
  assert.equal(replay.replayed, true);
  assert.equal(state.runs.length, 2);
  const conflict = await session.submit({ ...dynamic, evidence_append: 'Different evidence' });
  assert.equal(conflict.status, 'rejected');
  assert.equal(state.runs.length, 2);
  const followup = await session.submit({ ...next, id: 'after-evidence', prior_key: dynamic.id });
  assert.equal(followup.status, 'completed');
  assert.deepEqual(state.resumes, [added.turnId]);
  assert.equal(followup.threadId, initial.threadId);
  assert.equal(state.runs[2].suffix, next.suffix);
  assert.deepEqual(followup.evidenceInputSha256s, [added.inputSha256]);
});

test('refuses continuation when previously appended evidence is absent from history', async t => {
  const { state, restart } = await durableFixture(t);
  let session = await restart();
  await session.submit(first);
  const added = await session.submit({ ...next, id: 'with-evidence', evidence_append: 'approved new data' });
  state.omittedInput = added.inputSha256;
  session = await restart();
  const result = await session.submit({ ...next, id: 'after-evidence', prior_key: 'with-evidence' });
  assert.equal(result.status, 'rejected');
  assert.match(result.error, /authorized evidence/);
  assert.equal(state.runs.length, 2);
});

test('active thread cannot continue after its seed or appended evidence vanishes', async t => {
  for (const omission of ['seed', 'append']) {
    const { state, restart } = await durableFixture(t);
    const session = await restart();
    await session.submit(first);
    const added = await session.submit({ ...next, id: 'added', evidence_append: 'authorized update' });
    if (omission === 'seed') state.omittedSeed = true;
    else state.omittedInput = added.inputSha256;
    const result = await session.submit({ ...next, id: 'after', prior_key: 'added' });
    assert.equal(result.status, 'rejected');
    assert.match(result.error, omission === 'seed' ? /original evidence/ : /authorized evidence/);
    assert.equal(state.runs.length, 2);
    assert.equal(state.resumes.length, 0);
    assert.equal(state.activeChecks.length, 2);
  }
});

test('every appended evidence turn remains required after a later append and restart', async t => {
  const { state, restart } = await durableFixture(t);
  let session = await restart();
  await session.submit(first);
  const firstAppend = await session.submit({
    ...next, id: 'append-one', evidence_append: 'First authorized update',
  });
  const secondAppend = await session.submit({
    ...next, id: 'append-two', prior_key: 'append-one', evidence_append: 'Second authorized update',
  });
  assert.equal(secondAppend.status, 'completed');
  assert.deepEqual(secondAppend.evidenceInputSha256s, [firstAppend.inputSha256, secondAppend.inputSha256]);
  session = await restart();
  state.omittedInput = firstAppend.inputSha256;
  const result = await session.submit({ ...next, id: 'followup', prior_key: 'append-two' });
  assert.equal(result.status, 'rejected');
  assert.match(result.error, /authorized evidence/);
  assert.equal(state.runs.length, 3);
});

test('requires a durable prior for newly appended evidence', async t => {
  const { session, calls } = await makeSession(t);
  assert.equal((await session.submit({ ...first, evidence_append: 'data' })).status, 'rejected');
  assert.equal(calls.length, 0);
  const { state, restart } = await durableFixture(t);
  const durable = await restart();
  assert.equal((await durable.submit({ ...first, evidence_append: 'data' })).status, 'rejected');
  assert.equal(state.runs.length, 0);
});

test('recovers a lost reply to an appended-evidence turn without sending it twice', async t => {
  const { state, restart } = await durableFixture(t);
  let session = await restart();
  await session.submit(first);
  const dynamic = { ...next, id: 'lost-evidence', suffix: 'Lost reply', evidence_append: 'approved data' };
  assert.equal((await session.submit(dynamic)).status, 'pending');
  session = await restart();
  const recovered = await session.submit({ ...dynamic, replay_only: true });
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.appendedEvidenceSha256, hash(dynamic.evidence_append));
  assert.deepEqual(recovered.evidenceInputSha256s, [recovered.inputSha256]);
  assert.equal(state.runs.length, 2);
  const followup = await session.submit({ ...next, id: 'after-recovery', prior_key: dynamic.id });
  assert.equal(followup.status, 'completed');
  assert.equal(state.runs.length, 3);
});

test('a different configured model cannot inherit the earlier model’s thread', async t => {
  const { state, restart } = await durableFixture(t);
  const original = await restart();
  assert.equal((await original.submit(first)).status, 'completed');
  const changed = await restart({ model: 'gpt-6-luna' });
  const rejected = await changed.submit(next);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.turn_started, false);
  assert.equal(state.runs.length, 1);
  assert.deepEqual(state.resumes, []);
});

test('read-only replay across the claim-before-dispatch crash window never starts a turn', async t => {
  const { state, directory, restart } = await durableFixture(t);
  let session = await restart();
  const absent = await session.submit({ ...first, replay_only: true });
  assert.equal(absent.rejection, 'not_recorded');

  // Persist just the outer reservation, as it was immediately before the crash.
  const log = new CoordinatorRequestLog(join(directory, 'coordinator.sqlite'));
  try {
    const scope = hash(first.scope);
    const claim = log.claim({ id: first.id, scope, identify: prior => JSON.stringify([
      absent.model, absent.effort, scope, hash(first.prefix), hash(JSON.stringify(first.schema)),
      prior, hash(first.prefix + first.suffix),
    ]) });
    assert.equal(claim.status, 'claimed');
    assert.equal((await log.read(claim.record)).status, 'missing');
  } finally {
    log.close();
  }

  for (let restartCount = 0; restartCount < 2; restartCount++) {
    session = await restart();
    const result = await session.submit({ ...first, replay_only: true });
    assert.equal(state.runs.length, 0, 'read-only replay dispatched a model turn');
    assert.equal(result.status, 'pending');
    assert.equal(result.pending_request_id, first.id);
    assert.equal(result.turn_started, false);
    assert.equal(result.message, undefined);
    assert.equal(result.usage, undefined);
  }

  const completed = await session.submit(first);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.turn_started, true);
  session = await restart();
  const replayed = await session.submit({ ...first, replay_only: true });
  assert.equal(replayed.status, 'completed');
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.turn_started, false);
  assert.equal(replayed.threadId, completed.threadId);
  assert.equal(replayed.turnId, completed.turnId);
  assert.equal(replayed.message, completed.message);
  assert.deepEqual(replayed.usage, completed.usage);
  assert.equal(state.runs.length, 1);
});

test('read-only replay after a lost response verifies the original turn and preserves unknown usage', async t => {
  const { state, restart } = await durableFixture(t);
  let session = await restart();
  const lost = { ...first, suffix: 'Lost reply' };
  assert.equal((await session.submit(lost)).status, 'pending');
  session = await restart();
  const recovered = await session.submit({ ...lost, replay_only: true });
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.completion_source, 'durable_history');
  assert.equal(recovered.turn_started, false);
  assert.equal(recovered.turnId, 'turn-1');
  assert.equal(recovered.message, JSON.stringify({ turnId: 'turn-1' }));
  assert.equal(recovered.usage, null);
  assert.deepEqual(state.reads, ['turn-1']);
  assert.equal(state.runs.length, 1);
});

test('restart retrieves the exact lost result then sends only the new suffix in the original thread', async t => {
  const { state, directory, restart } = await durableFixture(t);
  const revision = { ...next, suffix: 'Lost reply' };
  let session = await restart();
  const initial = await session.submit(first);
  assert.equal((await session.submit(revision)).status, 'pending');
  const originalTrace = await readFile(join(directory, 'next.jsonl'), 'utf8');
  session = await restart();
  const wrong = await session.submit({ ...revision, suffix: 'Other' });
  assert.equal(wrong.status, 'rejected');
  assert.equal((await session.submit({ ...first, id: 'replacement' })).status, 'pending');
  const { prior_key: _original, ...redelivery } = revision;
  const recovered = await session.submit(redelivery);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.previous, first.id);
  assert.equal(recovered.threadId, initial.threadId);
  assert.equal(recovered.turnId, 'turn-2');
  assert.equal(recovered.completion_source, 'durable_history');
  assert.equal(recovered.usage, null);
  assert.equal(recovered.turn_started, false);
  assert.deepEqual(state.reads, ['turn-2']);
  assert.equal(await readFile(join(directory, 'next.jsonl'), 'utf8'), originalTrace);
  const final = await session.submit({ ...next, id: 'final', prior_key: next.id });
  assert.equal(final.status, 'completed');
  assert.equal(final.threadId, initial.threadId);
  assert.deepEqual(state.resumes, ['turn-2']);
  assert.deepEqual(state.runs.map(run => run.prefix), [prefix, '', '']);
  assert.equal((await session.submit(redelivery)).turn_started, false);
  assert.equal((await session.submit({ ...next, id: 'stale', prior_key: next.id })).status, 'rejected');
  assert.equal(state.runs.length, 3);
  assert.equal((await records(join(directory, 'replays.jsonl'))).filter(row => row.replayed).length, 2);
});

test('absent acceptance and conflicting evidence cannot start or settle another inference', async t => {
  const { state, restart } = await durableFixture(t);
  let session = await restart();
  const requests = ['No accepted ID', 'Contradictory reply', 'Different saved reply'].map((suffix, i) =>
    ({ ...first, scope: `case-${i}`, id: `case-${i}`, suffix }));
  for (const request of requests) assert.equal((await session.submit(request)).status, 'pending');
  session = await restart();
  for (const request of requests) assert.equal((await session.submit(request)).status, 'pending');
  assert.deepEqual(state.reads, ['turn-3']);
  assert.equal(state.runs.length, 3);
});

test('terminal failure recovery releases only the matching scope without dispatching the failed request', async t => {
  const { state, restart, directory } = await durableFixture(t);
  let session = await restart();
  const seeded = await session.submit(first);
  const failedRequest = { ...next, suffix: 'failed' };
  const stoppedRequest = { ...first, scope: 'other', id: 'cancelled', suffix: 'interrupted' };
  const activeRequest = { ...first, scope: 'busy', id: 'busy', suffix: 'inProgress' };
  for (const request of [failedRequest, stoppedRequest, activeRequest]) {
    assert.equal((await session.submit(request)).status, 'pending');
  }
  session = await restart();
  assert.equal((await session.submit({ ...failedRequest, suffix: 'new text' })).status, 'rejected');
  assert.equal((await session.submit({ ...first, id: 'premature' })).status, 'pending');
  for (const request of [failedRequest, stoppedRequest]) {
    const error = await session.submit(request);
    assert.equal(error.status, 'error');
    assert.equal(error.terminal_status, request.suffix);
    assert.equal(error.replayed, true);
    assert.equal(error.turn_started, false);
    assert.equal(error.usage, null);
    assert.equal(error.message, undefined);
    assert.equal(error.completion_source, 'durable_history');
    assert.ok((await records(join(directory, error.audit_trace))).some(row =>
      row.method === 'continuation/recoveredFailure' && row.params.turnId === error.turnId));
  }
  assert.equal((await session.submit(activeRequest)).status, 'pending');
  assert.equal((await session.submit({ ...first, scope: 'busy', id: 'busy-new' })).status, 'pending');
  assert.equal(state.runs.length, 4);
  assert.equal((await session.submit({ ...next, id: 'outdated-continuation' })).status, 'rejected');
  const repaired = await session.submit({ ...first, id: 'next-authorized' });
  assert.equal(repaired.status, 'completed');
  assert.notEqual(repaired.threadId, seeded.threadId);
  assert.equal(state.runs.length, 5);
});

test('a restored checkpoint without the original seed cannot authorize short continuation', async t => {
  const { state, restart } = await durableFixture(t);
  let session = await restart();
  const initial = await session.submit(first);
  session = await restart();
  const redelivered = await session.submit(first);
  assert.equal(redelivered.replayed, true);
  assert.equal(redelivered.turn_started, false);
  assert.deepEqual(redelivered.usage, initial.usage);
  assert.deepEqual(state.reads, []);
  state.omittedSeed = true;
  const result = await session.submit(next);
  assert.equal(result.status, 'rejected');
  assert.match(result.error, /original evidence/);
  assert.equal(state.runs.length, 1);
});

test('a durable predecessor hint cannot change a recorded request or move the current head backward', async t => {
  const { state, directory, restart } = await durableFixture(t);
  let session = await restart();
  const one = await session.submit(first);
  const two = { ...first, id: 'next', suffix: 'Second question' };
  const saved = await session.submit({ ...two, prior_hint: one.id });
  assert.equal(saved.status, 'completed');
  assert.equal(saved.previous, one.id);
  assert.equal(saved.threadId, one.threadId);
  const current = await session.submit({ ...two, prior_hint: two.id });
  assert.equal(current.replayed, true);
  assert.equal(current.scope_head, true);
  assert.equal(current.turnId, saved.turnId);
  assert.equal(current.turn_started, false);
  const later = await session.submit({ ...two, id: 'third', suffix: 'Later question', prior_hint: two.id });
  assert.equal(later.status, 'completed');
  for (const update of [
    { suffix: 'Changed question' }, { prefix: 'Changed material' },
    { schema: { type: 'object' } }, { scope: 'other' },
  ]) {
    const rejected = await session.submit({ ...two, ...update, prior_hint: later.id });
    assert.equal(rejected.rejection, 'conflict');
    assert.equal(rejected.turn_started, false);
  }
  const strictPredecessor = await session.submit({ ...two, prior_key: later.id });
  assert.equal(strictPredecessor.rejection, 'conflict');
  session = await restart();
  const older = await session.submit({ ...two, prior_hint: later.id });
  assert.equal(older.status, 'completed');
  assert.equal(older.turnId, saved.turnId);
  assert.equal(older.scope_head, false);
  const absent = await session.submit({ ...two, id: 'absent', replay_only: true });
  assert.equal(absent.rejection, 'not_recorded');
  assert.equal(absent.turn_started, false);
  assert.equal((await session.submit({ ...two, id: 'fourth', prior_hint: later.id })).threadId, one.threadId);
  assert.deepEqual(state.runs.map(row => row.suffix), [first.suffix, two.suffix, 'Later question', two.suffix]);
  assert.deepEqual((await records(join(directory, 'requests.jsonl'))).map(row => row.id),
    ['first', 'next', 'third', 'fourth']);
});
