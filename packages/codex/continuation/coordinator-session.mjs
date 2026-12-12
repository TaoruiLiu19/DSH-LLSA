/** Keep one signed-in Codex client available across work-order requests. */
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { connect, isTerminalFailure } from './app-server.mjs';
import { CoordinatorRequestLog } from './request-log.mjs';

const DEFAULT_MODEL = 'gpt-6.2-sol';
const DEFAULT_EFFORT = 'high';
const ID = /^(?!(?:requests|replays|con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9-]{1,70}$/;
const FIELDS = new Set(['id', 'prefix', 'suffix', 'schema', 'scope', 'prior_key', 'prior_hint', 'replay_only', 'evidence_append']);
const hash = value => createHash('sha256').update(value).digest('hex');
const line = value => `${JSON.stringify(value)}\n`;

export async function openCoordinatorSession(outputDir, {
  connectBroker, durable = false, model = DEFAULT_MODEL, effort = DEFAULT_EFFORT,
} = {}) {
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u.test(model) ||
      !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort)) {
    throw new Error('Select a Codex model and a supported reasoning effort');
  }
  await mkdir(outputDir, { recursive: true });
  if (durable) {
    const files = await readdir(outputDir);
    if (!files.includes('coordinator.sqlite') && files.some(file => file.endsWith('.jsonl'))) {
      throw new Error('Use a fresh directory to enable durable request recovery');
    }
  }
  const workspace = join(outputDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  let journal;
  let ledger;
  try {
    if (durable) journal = new CoordinatorRequestLog(join(outputDir, 'coordinator.sqlite'));
    ledger = await open(join(outputDir, 'requests.jsonl'), durable ? 'a' : 'ax');
  } catch (error) {
    journal?.close();
    throw error;
  }
  const ids = new Set();
  const successful = new Map();
  const latest = new Map();
  const pending = new Map();
  let broker;

  async function resetDeadBroker() {
    if (broker?.usable !== false) return;
    latest.clear();
    const stopped = broker;
    broker = undefined;
    await stopped.close();
  }

  async function ensureBroker() {
    await resetDeadBroker();
    if (!broker) {
      const connection = connectBroker ? connectBroker(workspace) : connect(workspace, { persistent: durable });
      try {
        await connection.initialize();
        if (!connectBroker && await connection.checkWorkspaceAccount() !== 'chatgpt') {
          throw new Error('Sign in to Codex with ChatGPT before starting a work order');
        }
      } catch (error) {
        await connection.close();
        throw error;
      }
      broker = connection;
    }
    return broker;
  }

  async function durableReceipt(record, request, identity, events, replayOnly) {
    const { id, prior } = record;
    const { scopeSha256, evidenceSha256, schemaSha256, userSha256, appendedEvidenceSha256 } = identity;
    const metadata = { id, model, effort, scopeSha256, evidenceSha256, schemaSha256, inputSha256: userSha256 };
    let parent;
    if (prior) {
      const row = journal.get(prior);
      if (row?.scope === scopeSha256) parent = (await journal.read(row)).value;
    }
    const compatible = !prior || (parent?.status === 'completed' && parent.seedInputSha256 &&
      parent.scopeSha256 === scopeSha256 && parent.evidenceSha256 === evidenceSha256 &&
      parent.schemaSha256 === schemaSha256 && parent.model === model && parent.effort === effort);
    const seedInputSha256 = prior ? parent?.seedInputSha256 : userSha256;
    const evidenceInputSha256s = [...(parent?.evidenceInputSha256s ?? []),
      ...(appendedEvidenceSha256 ? [userSha256] : [])];
    const finalize = reply => ({ ...reply, ...metadata, seedInputSha256, evidenceInputSha256s,
      ...(appendedEvidenceSha256 ? { appendedEvidenceSha256 } : {}), outputSha256: hash(reply.message),
      status: 'completed' });
    async function measure(stage, operation) {
      const started = performance.now();
      let succeeded = false;
      try {
        const value = await operation();
        succeeded = true;
        return value;
      } finally {
        events.push({ method: 'continuation/stageTiming', params: {
          stage, elapsedMs: Math.max(0, Math.round(performance.now() - started)), succeeded,
        } });
      }
    }

    const existing = await journal.read(record, async accepted => {
      if (!compatible || !accepted?.threadId || !accepted.turnId || accepted.inputSha256 !== userSha256 ||
          accepted.model !== model || accepted.effort !== effort) return;
      const observation = journal.observations(id);
      if (observation?.blocked) return;
      try {
        const connection = await ensureBroker();
        const proof = await connection.inspectAcceptedTurn(accepted, { includeFailure: true });
        if (proof?.threadId !== accepted.threadId || proof.turnId !== accepted.turnId ||
            proof.inputSha256 !== userSha256) return;
        if (isTerminalFailure(proof.status)) {
          const boundary = { threadId: proof.threadId, turnId: proof.turnId, inputSha256: proof.inputSha256,
            terminal_status: proof.status };
          events.push({ method: 'continuation/recoveredFailure', params: boundary });
          return { ...metadata, ...boundary, status: 'error', completion_source: 'durable_history', usage: null,
            error: `The original coordinator turn ended as ${proof.status}` };
        }
        if (proof.status !== 'completed' || typeof proof.message !== 'string' || !proof.message ||
            proof.outputSha256 !== hash(proof.message) ||
            (observation?.seen_answer && proof.outputSha256 !== observation.seen_answer)) return;
        events.push({ method: 'continuation/recoveredCompletion', params: {
          threadId: proof.threadId, turnId: proof.turnId, inputSha256: proof.inputSha256, outputSha256: proof.outputSha256,
        } });
        return finalize({ threadId: proof.threadId, turnId: proof.turnId, message: proof.message,
          usage: null, completion_source: 'durable_history' });
      } catch {
        // An unreadable or nonmatching history cannot authorize another inference.
        return;
      }
    });
    // A coordinator claim can survive a crash before the physical request was recorded.
    // A read-only replay may recover a known turn, but must never start a missing one.
    if (existing.status !== 'missing' || replayOnly) return existing;

    return journal.run(record, async ({ recordAccepted }) => {
      if (!compatible) return { status: 'rejected', error: 'Scope, evidence version or output contract changed' };
      try {
        const connection = await measure('connect', ensureBroker);
        if (parent && (latest.get(parent.threadId) !== prior || appendedEvidenceSha256 || parent.evidenceInputSha256s?.length)) {
          const active = latest.get(parent.threadId) === prior;
          const proof = await measure('read_checkpoint', () => active
            ? connection.verifyActiveCheckpoint(parent, { readInputs: true })
            : connection.resumeVerified(parent, { readInputs: true }));
          if (!proof.inputSha256s.includes(seedInputSha256)) {
            return { status: 'rejected', error: 'The resumed thread no longer contains the original evidence' };
          }
          if (!(parent.evidenceInputSha256s ?? []).every(input => proof.inputSha256s.includes(input))) {
            return { status: 'rejected', error: 'The resumed thread no longer contains the authorized evidence' };
          }
          events.push({ method: active ? 'continuation/verifiedCheckpoint' : 'continuation/resumedCheckpoint', params: {
            threadId: proof.threadId, turnId: proof.turnId, seedInputSha256,
          } });
        }
        const reply = await measure('model_turn', () => connection.run(request, events, parent, { onAccepted: recordAccepted,
          allowUnmeteredCompletion: true }));
        const completed = finalize({ ...reply, usage_source: 'codex_normalized' });
        latest.set(reply.threadId, id);
        return completed;
      } catch (error) {
        const sent = events.some(event => event.method === 'turn/start');
        if (parent && sent) latest.delete(parent.threadId);
        const terminalFailure = isTerminalFailure(error.terminalStatus) && !error.recoveryBlocked;
        if (sent && !terminalFailure) {
          journal.observeFailure(id, error);
          throw error;
        }
        return { status: 'error', error: String(error.message ?? error).slice(0, 500), usage: error.usage,
          terminal_status: terminalFailure ? error.terminalStatus : undefined };
      }
    });
  }

  async function submit(request) {
    const started = performance.now();
    const id = typeof request?.id === 'string' && ID.test(request.id) ? request.id : null;
    const result = { id, model, effort, status: 'rejected', turn_started: false,
      ...(durable ? { thread_persistence: 'durable' } : {}) };
    const events = [];
    let trace;
    let replay = false;

    async function finish(error) {
      if (error) result.error = String(error.message ?? error).slice(0, 500);
      result.elapsed_ms = Math.round(performance.now() - started);
      const { message, ...receipt } = result;
      if (trace) {
        await appendFile(trace, events.map(line).join('') + line({ method: 'continuation/result', params: receipt }), 'utf8');
      }
      if (replay) await appendFile(join(outputDir, 'replays.jsonl'), line(receipt), 'utf8');
      else await ledger.appendFile(line(receipt), 'utf8');
      return result;
    }

    if (id === null || (!journal && ids.has(id))) return finish('Invalid or duplicate request id');
    if (!journal) {
      ids.add(id);
      trace = join(outputDir, `${id}.jsonl`);
      await writeFile(trace, '', { encoding: 'utf8', flag: 'wx' });
    }

    const { prefix, suffix, schema, scope, prior_key: suppliedPrior, prior_hint: priorHint, replay_only: replayOnly,
      evidence_append: appendedEvidence } = request;
    if (Array.isArray(request) || Object.keys(request).some(key => !FIELDS.has(key)) ||
        typeof prefix !== 'string' || !prefix || typeof suffix !== 'string' || !suffix ||
        !schema || typeof schema !== 'object' || Array.isArray(schema) ||
        typeof scope !== 'string' || !scope.trim() || Buffer.byteLength(scope) > 1024 ||
        (suppliedPrior != null && (typeof suppliedPrior !== 'string' || !ID.test(suppliedPrior))) ||
        (priorHint !== undefined && (!journal || suppliedPrior != null || typeof priorHint !== 'string' || !ID.test(priorHint))) ||
        (appendedEvidence !== undefined && (!journal || typeof appendedEvidence !== 'string' || !appendedEvidence ||
          suppliedPrior == null)) ||
        (replayOnly !== undefined && (!journal || typeof replayOnly !== 'boolean'))) {
      return finish('Invalid coordinator request');
    }
    const schemaText = JSON.stringify(schema);
    const wireSuffix = appendedEvidence === undefined ? suffix :
      'New authorized evidence (JSON string):\n' + JSON.stringify(appendedEvidence) + '\n\nCurrent request:\n' + suffix;
    if (Buffer.byteLength(prefix) + Buffer.byteLength(wireSuffix) > 300_000 || Buffer.byteLength(schemaText) > 64_000) {
      return finish('Coordinator request exceeds size limit');
    }

    const schemaSha256 = hash(schemaText);
    const evidenceSha256 = hash(prefix);
    const scopeSha256 = hash(scope);
    const userHash = prior => hash(prior == null ? prefix + wireSuffix : wireSuffix);
    const claim = journal?.claim({ id, scope: scopeSha256, explicitPrior: suppliedPrior, priorHint, replayOnly,
      identify: prior => JSON.stringify([model, effort, scopeSha256, evidenceSha256, schemaSha256, prior, userHash(prior)]) });
    const priorKey = claim?.record ? claim.record.prior : suppliedPrior ?? null;
    const mode = priorKey == null ? 'inline' : 'followup';
    const wirePrefix = mode === 'inline' ? prefix : '';
    const traceRequest = { method: 'continuation/request', params: {
      id, mode, model, effort, previous: priorKey ?? undefined,
      prefixSha256: hash(wirePrefix), evidenceSha256, schemaSha256, scopeSha256,
      ...(appendedEvidence === undefined ? {} : { appendedEvidenceSha256: hash(appendedEvidence) }),
      prefixBytes: Buffer.byteLength(wirePrefix), userSha256: userHash(priorKey),
      userBytes: Buffer.byteLength(wirePrefix + wireSuffix),
    } };
    if (journal) {
      replay = claim.status !== 'claimed' || claim.existing;
      trace = join(outputDir, replay ? `${id}.replay-${randomUUID()}.jsonl` : `${id}.jsonl`);
      await writeFile(trace, '', { encoding: 'utf8', flag: 'wx' });
      result.audit_trace = basename(trace);
      if (claim.status === 'pending') {
        Object.assign(result, { status: 'pending', pending_request_id: claim.id });
        return finish('The original coordinator request is awaiting confirmation');
      }
      if (claim.status !== 'claimed') {
        result.rejection = claim.status;
        return finish(`Coordinator request identity or predecessor rejected: ${claim.status}`);
      }
      await appendFile(trace, line(traceRequest), 'utf8');
      Object.assign(result, { mode, previous: priorKey ?? undefined });
      const receipt = await durableReceipt(claim.record, { mode, prefix: wirePrefix, suffix: wireSuffix, model, effort, schema },
        traceRequest.params, events, replayOnly);
      if (receipt.status === 'completed') {
        Object.assign(result, receipt.value);
        journal.finish(id, result.status);
      } else {
        Object.assign(result, { status: 'pending', pending_request_id: id, usage: receipt.value?.usage });
      }
      result.turn_started = events.some(event => event.method === 'turn/start');
      if (receipt.replayed && !result.turn_started) {
        result.replayed = true;
        result.scope_head = journal.latest(scopeSha256)?.id === id;
      }
      return finish();
    }
    await appendFile(trace, line(traceRequest), 'utf8');
    result.mode = mode;
    result.previous = priorKey ?? undefined;

    const priorPending = pending.get(scopeSha256);
    if (priorPending) {
      Object.assign(result, { status: 'pending', ...priorPending });
      return finish('The original coordinator request is awaiting confirmation');
    }

    const prior = successful.get(priorKey);
    if (mode === 'followup') {
      if (!prior || broker?.usable === false || latest.get(prior.result.threadId) !== priorKey) {
        return finish('The follow-up requires the latest successful request of its live thread');
      }
      if (prior.scopeSha256 !== scopeSha256 || prior.evidenceSha256 !== evidenceSha256 || prior.schemaSha256 !== schemaSha256) {
        return finish('Scope, evidence version or output contract changed; start a fresh coordinator request');
      }
    }

    try {
      const connection = await ensureBroker();
      const reply = await connection.run({ mode, prefix: wirePrefix, suffix, model, effort, schema },
        events, prior?.result, { allowUnmeteredCompletion: true });
      Object.assign(result, reply, { status: 'completed', usage_source: 'codex_normalized' });
      successful.set(id, { result, scopeSha256, evidenceSha256, schemaSha256 });
      latest.set(result.threadId, id);
    } catch (error) {
      if (error.pendingTurn) {
        result.status = 'pending';
        const proof = { pending_request_id: id, pending_turn: error.pendingTurn };
        pending.set(scopeSha256, proof);
        Object.assign(result, proof);
      } else result.status = 'error';
      result.error = String(error.message ?? error).slice(0, 500);
      if (isTerminalFailure(error.terminalStatus) && !error.recoveryBlocked) result.terminal_status = error.terminalStatus;
      if (error.usage) result.usage = error.usage;
      if (prior && events.some(event => event.method === 'turn/start')) latest.delete(prior.result.threadId);
    }
    result.turn_started = events.some(event => event.method === 'turn/start');
    return finish();
  }

  return {
    submit,
    async close() {
      try {
        if (broker) await broker.close();
      } finally {
        journal?.close();
        await ledger.close();
      }
    },
  };
}

async function main() {
  const { values, positionals } = parseArgs({ options: {
    model: { type: 'string' }, effort: { type: 'string' }, help: { type: 'boolean' },
  }, allowPositionals: true });
  if (values.help) {
    console.log('Usage: node coordinator-session.mjs <state-directory> [--model MODEL] [--effort EFFORT]');
    return;
  }
  if (positionals.length !== 1) throw new Error('Supply one state directory. Use --help for usage.');
  const session = await openCoordinatorSession(resolve(positionals[0]), { durable: true, model: values.model, effort: values.effort });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const text of input) {
      let request;
      if (Buffer.byteLength(text) <= 1_500_000) {
        try {
          request = JSON.parse(text);
        } catch {
          // Invalid lines receive the same auditable rejection as a missing request id.
        }
      }
      const response = await session.submit(request);
      await new Promise((done, fail) => process.stdout.write(line(response), error => error ? fail(error) : done()));
    }
  } finally {
    input.close();
    await session.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
