import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { isEffortLevel } from '../leanlink/team.mjs';
import { connect } from './app-server.mjs';
import { issueKind, providerDetails, sanitizeTelemetry } from './provider-code.mjs';
export { sanitizeTelemetry } from './provider-code.mjs';
import { temporaryTextProfile } from './text-profile.mjs';

const schema = {
  type: 'object', properties: { answer: { type: 'string' } },
  required: ['answer'], additionalProperties: false,
};
const developerInstructions = 'Review only the supplied brief. Never use tools or delegate. ' +
  'Return JSON with one string field "answer". Within it follow the brief’s requested language and format. ' +
  'Otherwise give a concise conclusion and checkable evidence, preferably within 500 characters.';
const disabled = [
  'apps', 'plugins', 'hooks', 'shell_snapshot', 'multi_agent', 'multi_agent_v2',
  'code_mode.enabled', 'code_mode_only', 'unified_exec', 'computer_use', 'image_generation',
  'tool_suggest', 'sleep_tool', 'skill_mcp_dependency_install',
].flatMap(key => ['-c', `features.${key}=false`]);

// Keep the local Codex sign-in, OS runtime and network settings. Do not propagate
// parent session IDs, application secrets, plugin settings or runtime preload flags.
const inherited = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|TEMP|TMP|TMPDIR|LANG|LC_\w+|CODEX_HOME|XDG_CONFIG_HOME|HTTPS?_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/iu;

function usable(usage) {
  return usage && usage.input_tokens + usage.output_tokens > 0 &&
    (usage.cache_write_input_tokens == null ||
      usage.cache_write_input_tokens <= usage.input_tokens - usage.cached_input_tokens);
}

const safeId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(id);

function providerFailure(events, accepted) {
  // The listener can buffer notifications before turn/start returns. Match
  // both IDs and ignore ambiguous terminal histories.
  const matches = events.filter(({ method, params }) => method === 'turn/completed' &&
    params.threadId === accepted.threadId && params.turn.id === accepted.turnId);
  if (matches.length !== 1) return;
  const { status, error } = matches[0].params.turn;
  if (status !== 'failed') return;
  return providerDetails(error?.codexErrorInfo);
}

// Don't spend retries on a known identity, protocol or quota problem.
// A matched overload is left to the host's admission policy.
const retryable = kind => !['auth','quota','protocol','overload','cancelled'].includes(kind);

/** One fresh server, one ephemeral thread and at most one inference request per reviewer. */
export async function reviewOnce({ brief, model, effort, signal }, {
  spawnProcess = spawn, timeout, contract, onAccepted, onCompleted, beforeSubmit, onPressure, patient = false,
  retryGrace = process.env.CODEX_LEANLINK_RETRY_GRACE === '1',
} = {}) {
  if (typeof patient !== 'boolean') throw new TypeError('Expected a Boolean patient option');
  const events = [];
  let cwd, bridge, usage, profile, accepted, completed = false, streamed = false;
  const origin = performance.now();
  const elapsed = () => Math.round(performance.now() - origin);
  const metrics = {initMs:0,account:[]};
  let trace, reserveExpired = false;
  function telemetry(cause, metered = usage) {
    const data = {
      ...metrics, elapsedMs:elapsed(),
      notices:trace?.notices ?? 0, errors:trace?.errors ?? 0, retries:trace?.retries ?? 0,
      meter:metered ? 'valid' : trace?.meterAt != null ? 'invalid' : 'missing',
      lastError:trace?.lastError, httpStatus:trace?.httpStatus,
    };
    for (const field of ['firstEvent','lastEvent','firstOutput','terminal','meter']) {
      const at = trace?.[field+'At'];
      if (at != null) data[field+'Ms'] = Math.round(at-origin);
    }
    if (trace?.retryAt) data.retryOffsetsMs = trace.retryAt.map(at=>Math.round(at-origin));
    const kind = issueKind(cause);
    if (cause?.rpcCode != null || cause?.httpStatus != null || cause?.providerCode || kind!=='rpc') {
      data.lastError = kind;
      data.httpStatus = cause.httpStatus;
      data.rpcCode = cause.rpcCode;
    }
    return sanitizeTelemetry(data);
  }
  let phase = 'Invalid review request', accountIssue;
  // Leave room for local admission before the per-turn idle timer starts.
  // Progress never extends the absolute bound. Explicit caller limits also
  // cover setup and cleanup, including configurations with short deadlines.
  const budget = timeout ?? (patient ? 210_000 : 110_000);
  // Opt-in, bounded extra time for this already accepted turn only. The
  // provider may still be backing off when the ordinary patient limit hits.
  const graceMs = patient && timeout == null && retryGrace === true ? 60_000 : 0;
  const earlyStop = graceMs ? new AbortController() : undefined;
  let retrySeen = false;
  const deadline = graceMs ? AbortSignal.any([earlyStop.signal,AbortSignal.timeout(budget+graceMs)])
    : AbortSignal.timeout(budget);
  const cutoff = graceMs ? setTimeout(()=>{
    if(accepted && retrySeen && !completed)metrics.retryGraceMs=graceMs;
    else earlyStop.abort(new DOMException('Review timed out','TimeoutError'));
  },budget) : undefined;
  cutoff?.unref?.();
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // Prevent a slow preflight from spending a turn with little chance of
  // completing. No new cutoff applies after submission. Short caller budgets
  // stay under the caller's control.
  const reserveMs = timeout == null ? (patient ? 60_000 : 30_000) : 0;
  function preflightBudget(wait = 0) {
    stop.throwIfAborted();
    const left = budget - elapsed();
    if (left - wait < reserveMs) {
      metrics.reserveMs = reserveMs;
      metrics.remainingMs = Math.max(0,left);
      reserveExpired = true;
      throw new Error('Insufficient time to start a review');
    }
  }
  async function run() {
    if (typeof brief !== 'string' || !brief.trim() || Buffer.byteLength(brief) > 32768 ||
        typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u.test(model) ||
        !isEffortLevel(effort)) throw new Error(phase);
    stop.throwIfAborted();
    phase = 'Could not initialize local Codex review';
    if (spawnProcess===spawn) profile=await temporaryTextProfile(model,stop);
    cwd = await mkdtemp(join(tmpdir(), 'leanlink-review-'));
    stop.throwIfAborted();
    const open = () => connect(cwd, {
      developerInstructions: contract?.instructions ?? developerInstructions, reviewOnly: true,
      // Patient callers prefer waiting for the accepted request over losing
      // it to a shorter idle timer. Setup still consumes the same budget.
      signal: stop, turnTimeout: patient || timeout != null ? budget+graceMs : 80_000,
      refreshOnProgress: !patient && timeout == null,
      spawnProcess(command, args, options) {
        const env = Object.fromEntries(Object.entries(options.env).filter(([key]) => inherited.test(key)));
        return spawnProcess(command, [...args, ...disabled, '-c', 'agents.enabled=false', '-c', 'mcp_servers.node_repl.enabled=false', ...(profile?.args??[])],
          { ...options, env, signal: stop });
      },
    });
    async function initialize() {
      const then = elapsed();
      try {
        bridge = open();
        await bridge.initialize();
      } finally { metrics.initMs += elapsed()-then; }
    }
    await initialize();
    phase = 'Signed-in Codex ChatGPT account required';
    // An account/read timeout can outlive the app server's first connection.
    // Reconnect once on a transport error, within the same overall deadline.
    // Neither a confirmed wrong identity nor a paid turn can enter this loop.
    let account, emptyReads = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      preflightBudget();
      const then = elapsed();
      try {
        account = await bridge.checkWorkspaceAccount();
        // A failed RPC did not tell us whether a user was signed in.
        accountIssue = account == null ? 'unavailable' : account === 'chatgpt' ? undefined : 'identity';
        metrics.account.push({ms:elapsed()-then,kind:accountIssue ?? 'ok'});
        if (account != null || ++emptyReads === 2) break;
      } catch (cause) {
        const kind = deadline.aborted ? 'timeout' : stop.aborted ? 'cancelled' : issueKind(cause);
        metrics.account.push({ms:elapsed()-then,kind,code:cause?.rpcCode,httpStatus:cause?.httpStatus});
        accountIssue = 'transport';
        if (attempt === 2 || !retryable(kind) || stop.aborted) throw cause;
        if (attempt === 1) {
          accountIssue = 'reconnect';
          await bridge.close();
          bridge = undefined;
          preflightBudget(1200);
          await delay(1200, undefined, {signal:stop});
          await initialize();
          continue;
        }
      }
      preflightBudget(350);
      await delay(350, undefined, {signal:stop});
    }
    stop.throwIfAborted();
    if (account !== 'chatgpt') throw new Error(phase);
    phase = 'Codex review failed or could not be verified';
    preflightBudget();
    const result = await bridge.run({ mode: 'inline', prefix: '', suffix: brief, model, effort, schema: contract?.schema ?? schema },
      events, undefined, { onPressure:event=>{
        // Only the transport can emit this, after matching thread and turn.
        const t=event.telemetry;
        if(t.retries>=2 && ['connect','timeout','rpc'].includes(t.lastError))retrySeen=true;
        return onPressure?.(event);
      }, beforeSubmit: () => {
        preflightBudget();
        if (beforeSubmit && beforeSubmit() !== true) return false;
        preflightBudget();
        metrics.setupMs = elapsed();
        return true;
      }, onAccepted: info => {
        metrics.admissionMs = elapsed();
        accepted = info;
        return onAccepted?.(info);
      } });
    trace = result.trace;
    completed = true;
    streamed = result.streamed === true;
    phase = 'Missing or inconsistent Codex review usage';
    if (!usable(result.usage) || !isDeepStrictEqual(result.usage, result.thread_total_usage)) throw new Error(phase);
    usage = result.usage;
    onCompleted?.();
    stop.throwIfAborted();
    phase = 'Invalid Codex review answer';
    const answer = JSON.parse(result.message);
    if (!contract && (typeof answer?.answer !== 'string' || !answer.answer.trim() || Object.keys(answer).length !== 1))
      throw new Error(phase);
    phase = 'Could not close local Codex review';
    return { text: contract ? result.message : answer.answer, usage, threadId: result.threadId, turnId: result.turnId,
      ...(contract?.reportProfile ? { profile: profile ? 'compact' : 'standard' } : {}) };
  }

  async function cleanup() {
    try { await bridge?.close(); }
    finally {
      try { await profile?.close(); }
      finally { if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
    }
  }

  try {
    // Preserve the original failure and any verified counters even if the
    // already-stopped worker also fails to close its pipes.
    let cleanupError;
    const result = await run().finally(() => cleanup().catch(error => { cleanupError = error; }));
    if (cleanupError) throw cleanupError;
    // A valid, fully metered answer arrived before the review deadline.
    // The default deadline crossing during teardown alone cannot undo it.
    if (timeout != null) stop.throwIfAborted();
    else signal?.throwIfAborted();
    return { ...result, telemetry:telemetry() };
  } catch (cause) {
    trace ??= cause?.trace;
    const started = events.some(event => event.method === 'turn/start');
    // Never return server errors, local paths, the brief or partial model output to the caller.
    const kind = cause?.code === 'CODEX_TURN_TIMEOUT' ? 'idle' :
      cause?.code === 'CODEX_RPC_TIMEOUT' ? 'rpc' : cause?.code === 'CODEX_CLOSE_TIMEOUT' ? 'cleanup' : undefined;
    const expired = !signal?.aborted && (deadline.aborted || reserveExpired || !!kind);
    const stale = !started && !expired && !stop.aborted && cause?.code === 'CODEX_STALE_INPUT';
    if (expired) phase = 'Codex review timed out';
    else if (stop.aborted) phase = 'Codex review cancelled';
    else if (stale) phase = 'Review input changed before submission';
    const error = new Error(phase);
    error.started = started;
    error.accepted = !!accepted;
    error.reason = expired ? 'deadline' : stop.aborted ? 'cancelled' : stale ? 'stale' : 'runtime';
    const threadId = accepted?.threadId ?? events.find(event => event.method === 'thread/start')?.params?.threadId;
    if (safeId(threadId)) error.threadId = threadId;
    if (safeId(accepted?.turnId)) error.turnId = accepted.turnId;
    error.stage = stop.aborted || expired ? 'stopped' : stale ? 'stale' : started ? 'inference' :
      phase.startsWith('Signed-in') ? 'account' : phase.startsWith('Could not initialize') ? 'startup' :
      cause?.message === 'Review thread has external tools' ? 'tools' :
      cause?.message === 'Unexpected review model or permissions' ? 'permissions' : 'preflight';
    if (accountIssue && !started && !stop.aborted) error.accountIssue = accountIssue;
    if (error.stage === 'inference' && accepted && !cause?.recoveryBlocked)
      Object.assign(error, providerFailure(events, accepted));
    error.setupRetryable = !started && !stop.aborted && retryable(issueKind(cause)) && ['startup', 'preflight'].includes(error.stage);
    if (usage) error.usage = usage;
    else if (started && usable(cause?.usage)) error.usage = cause.usage;
    if (expired) {
      const observed = { progress:streamed || !!cause?.observed?.progress, answer:completed || !!cause?.observed?.answer,
        terminal:completed || !!cause?.observed?.terminal, usage:!!error.usage };
      error.observed = observed;
      error.deadlineKind = kind ?? 'overall';
      error.deadlineStage = completed || kind === 'cleanup' ? 'cleanup' :
        !started ? 'setup' : !accepted ? 'admission' : !observed.answer ? 'inference' :
        !observed.terminal ? 'completion' : 'usage';
    }
    error.telemetry = telemetry(cause,error.usage);
    throw error;
  } finally {
    clearTimeout(cutoff);
  }
}
