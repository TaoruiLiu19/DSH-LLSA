/** Present a real standalone user-message boundary to the signed-in Codex runtime. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isProviderHttpStatus, isRpcCode, issueKind, providerDetails } from './provider-code.mjs';

const instructions = resolve(import.meta.dirname, 'model-instructions.txt');
const quietItem = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan']);
const outputDeltas = new Set(['item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta']);
const sha256 = text => createHash('sha256').update(text).digest('hex');
export const isTerminalFailure = status => status === 'failed' || status === 'interrupted';
const safeConfig = {
  forced_login_method: 'chatgpt',
  model_provider: 'leanlink_https',
  'model_providers.leanlink_https.name': 'OpenAI',
  'model_providers.leanlink_https.wire_api': 'responses',
  'model_providers.leanlink_https.requires_openai_auth': true,
  'model_providers.leanlink_https.supports_websockets': false,
  'model_providers.leanlink_https.request_max_retries': 0,
  'model_providers.leanlink_https.stream_max_retries': 0,
  model_instructions_file: instructions.replaceAll('\\', '/'),
  web_search: 'disabled',
  sandbox_mode: 'read-only',
  approval_policy: 'never',
  project_doc_max_bytes: 0,
  'features.memories': false,
  'features.external_agent_memory_import': false,
  'features.shell_tool': false,
  'features.view_image': false,
};

function cleanEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:OPENAI|DEEPSEEK|ANTHROPIC|CHATGPT)_/i.test(key) &&
    !/(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET|CREDENTIAL|PASSWORD)$/i.test(key)));
}

function turnCounters(raw) {
  if (!raw) return;
  const counters = {
    input_tokens: raw.inputTokens, cached_input_tokens: raw.cachedInputTokens,
    output_tokens: raw.outputTokens, reasoning_output_tokens: raw.reasoningOutputTokens,
    cache_write_input_tokens: raw.cacheWriteInputTokens ?? null,
  };
  if (Object.values(counters).slice(0, 4).some(value => !Number.isSafeInteger(value) || value < 0) ||
    counters.cached_input_tokens > counters.input_tokens || counters.reasoning_output_tokens > counters.output_tokens ||
    (counters.cache_write_input_tokens !== null &&
      (!Number.isSafeInteger(counters.cache_write_input_tokens) || counters.cache_write_input_tokens < 0))) return;
  return counters;
}

export function failedTurnUsage(snapshot, previousTotal) {
  const last = turnCounters(snapshot?.last);
  const total = turnCounters(snapshot?.total);
  if (!last || !total || last.input_tokens + last.output_tokens === 0) return;
  if (Object.entries(last).every(([key, count]) =>
    count === null || total[key] === null || previousTotal?.[key] === null ||
    total[key] - (previousTotal ? previousTotal[key] : 0) === count)) return last;
}

function messageText({ mode, prefix, suffix }) {
  return mode === 'inline' ? prefix + suffix : suffix;
}

export function connect(cwd, { spawnProcess = spawn, rpcTimeout = 20_000, turnTimeout = 180_000,
  developerInstructions = 'Use the supplied work order and sources. Never call tools. Return the requested JSON.',
  modelInstructionsFile = safeConfig.model_instructions_file,
  persistent = false, reviewOnly = false, signal, refreshOnProgress = false,
} = {}) {
  const config = Object.entries({ ...safeConfig, model_instructions_file: modelInstructionsFile })
    .flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]);
  config.push('-c', 'mcp_servers={}', '-c', 'notify=[]');
  config.push('-c', 'skills.include_instructions=false');
  const env = cleanEnvironment();
  const child = spawnProcess('codex', ['app-server', '--stdio', ...config], {
    cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const reader = createInterface({ input: child.stdout });
  const notices = new EventEmitter();
  const pending = new Map();
  let nextId = 0;
  let brokerError, draining, drainTimer;
  let closing;
  const exited = new Promise(done => child.once('close', done));

  function abort(problem) {
    if (brokerError) return;
    brokerError = problem;
    clearTimeout(drainTimer);
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(problem);
    }
    pending.clear();
    notices.emit('abort', problem);
  }

  reader.on('line', (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      abort(new Error('Invalid Codex app-server event'));
      child.kill();
      return;
    }
    if (event.method && event.id != null) {
      // This continuation permits model text output only, with no approval or tool service.
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: event.id,
        error: { code: -32601, message: 'No approval or tool service for this test' } }) + '\n');
      abort(new Error(`Unexpected Codex request: ${event.method}`));
      child.kill();
      return;
    }
    if (event.id != null) {
      const request = pending.get(event.id);
      if (!request) return;
      pending.delete(event.id);
      clearTimeout(request.timeout);
      if (!event.error) request.resolve(event.result);
      else if (!reviewOnly) request.reject(new Error(`${request.method}: ${event.error.message}`));
      else {
        const {code, data} = event.error;
        const failure = new Error(`Codex RPC failed: ${request.method}`);
        if (isRpcCode(code)) failure.rpcCode = code;
        if (isProviderHttpStatus(data?.httpStatusCode)) failure.httpStatus = data.httpStatusCode;
        Object.assign(failure, providerDetails(data?.codexErrorInfo));
        request.reject(failure);
      }
      return;
    }
    notices.emit('event', event);
  });
  child.on('error', abort);
  child.stdin.on('error', abort);
  // Windows can report a clean exit before stdout has emitted the last
  // receipt. Close admission immediately. Only drain an existing text turn.
  const eof = Object.assign(new Error('Codex review output ended'), {code:'CODEX_EOF'});
  const endReview = () => abort(eof);
  child.on('exit', (code, exitSignal) => {
    if (!reviewOnly || code !== 0 || exitSignal)
      return abort(new Error(`Codex app-server exited (${code ?? exitSignal})`));
    if (!brokerError && !draining) {
      draining = eof;
      drainTimer = setTimeout(endReview, 500);
    }
  });
  if (reviewOnly) {
    reader.once('close', endReview);
    child.once('close', endReview);
    child.stdout.on('error', abort);
  }
  // Process termination can be asynchronous. Stop accepting work immediately,
  // including the gap between a successful preflight and turn submission.
  const stop = () => abort(new Error('Codex app-server stopped'));
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });

  function write(payload) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
  }

  function rpc(method, params) {
    if (brokerError || draining) return Promise.reject(brokerError ?? draining);
    return new Promise((resolveResult, reject) => {
      const id = ++nextId;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error(`Timed out waiting for ${method}`), { code: 'CODEX_RPC_TIMEOUT' }));
      }, rpcTimeout);
      pending.set(id, { method, resolve: resolveResult, reject, timeout });
      write({ id, method, params });
    });
  }

  async function run(request, events, previous, { onAccepted, beforeSubmit, onPressure, allowUnmeteredCompletion = false } = {}) {
    if (brokerError || draining) throw brokerError ?? draining;
    const { mode, prefix, suffix, model, effort, schema } = request;
    let threadId = previous?.threadId;
    if (previous) {
      events.push({ method: 'continuation/continue', params: {
        threadId, previous: previous.id, previousTurnId: previous.turnId,
      } });
    } else {
      const { thread, model: effectiveModel, sandbox, approvalPolicy, modelProvider } = await rpc('thread/start', {
        ephemeral: !persistent, model, cwd, approvalPolicy: 'never', sandbox: 'read-only', environments: [],
        developerInstructions, historyMode: 'legacy',
      });
      if (!thread?.id || thread.ephemeral !== !persistent) throw new Error('Unexpected continuation thread persistence');
      threadId = thread.id;
      events.push({ method: 'thread/start', params: { threadId, model, ephemeral: !persistent } });
      if (reviewOnly) {
        if (effectiveModel !== model || modelProvider !== safeConfig.model_provider ||
            sandbox?.type !== 'readOnly' || approvalPolicy !== 'never')
          throw new Error('Unexpected review model or permissions');
        // A read-only filesystem does not restrict external MCP tools.
        const servers = await rpc('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' });
        // Disabled entries remain visible in the status response on Codex Desktop.
        if (!Array.isArray(servers.data) || servers.nextCursor != null || servers.data.some(server =>
          server.runtimeStatus !== 'disabled' || server.toolsError || !server.tools ||
          Object.keys(server.tools).length || server.resources?.length || server.resourceTemplates?.length))
          throw new Error('Review thread has external tools');
      }
    }
    if (brokerError || draining) throw brokerError ?? draining;
    // The host can change while awaiting login/model/tool checks. No await
    // separates this final synchronous check from the first turn/start.
    if (beforeSubmit) {
      let current = false;
      try { current = beforeSubmit() === true; } catch { /* cannot verify */ }
      if (!current) throw Object.assign(new Error('Review input changed'), {code:'CODEX_STALE_INPUT'});
      if (brokerError || draining) throw brokerError ?? draining;
    }
    const observed = new Map();
    let boundary, accepted, failure, usageTimer, recoveryTimer, recovery, closed = false, startedRequest = false;
    let finish, rejectWait;
    const completed = new Promise((resolveTurn, rejectTurn) => { finish = resolveTurn; rejectWait = rejectTurn; });
    // The listener attaches before turn/start, so it also catches fast or mocked servers.
    completed.catch(() => {});
    const deadline = Object.assign(new Error('Timed out waiting for a complete Codex turn and usage'),
      { code: 'CODEX_TURN_TIMEOUT' });
    // One-shot review has a separate end-to-end cap in reviewOnce. A slow
    // startup/ack should not consume the accepted turn's entire waiting time.
    let finalGrace, idleExpired = false, failureMeter;
    const armTimeout = () => setTimeout(() => {
      if (finalGrace) idleExpired = true;
      else rejectWait(deadline);
    }, turnTimeout);
    let timer = reviewOnly ? undefined : armTimeout();
    function progress(turnId,state) {
      // Never use status chatter, unrelated turns or a pre-admission event as a
      // heartbeat. The caller owns a separate, non-renewable absolute deadline.
      if (reviewOnly && refreshOnProgress && signal && boundary === turnId &&
          !state.terminal && !state.message && !failure && !signal.aborted) {
        clearTimeout(timer);
        timer = armTimeout();
      }
    }
    let recoveryBlocked = false;
    const abortWait = (problem) => {
      if (problem === eof) {
        // Buffered notifications and the turn/start response can share a
        // chunk. Wait for its ID, then require all three matching events.
        if (!boundary) return;
        const state = observed.get(boundary);
        if (state?.terminal?.status === 'completed' && state.message && state.usage) return;
      }
      failure ??= problem;
      rejectWait(failure);
    };
    function rejectConflictingObservation(message) {
      recoveryBlocked = true;
      abortWait(new Error(message));
    }
    async function recover() {
      if (!accepted || !persistent || !allowUnmeteredCompletion || closed || failure) return false;
      if (recovery) return recovery;
      recovery = (async () => {
        try {
          const proof = await readAcceptedTurn(accepted, { observedText: () => observed.get(boundary)?.message });
          const state = observed.get(boundary) ?? {};
          if (!proof || failure || closed || (state.terminal && state.terminal.status !== 'completed') ||
              (state.message !== undefined && state.message !== proof.message)) return false;
          if (!state.terminal || !state.message) {
            state.terminal ??= { id: boundary, status: 'completed' };
            state.message ??= proof.message;
            state.recovered = true;
            observed.set(boundary, state);
            const { message: _message, ...metadata } = proof;
            events.push({ method: 'continuation/recoveredCompletion', params: metadata });
          }
          return true;
        } catch {
          return false;
        }
      })();
      try { return await recovery; }
      finally { recovery = undefined; }
    }
    function maybeFinish() {
      const { terminal, usage, message } = observed.get(boundary) ?? {};
      if (terminal && terminal.status !== 'completed') {
        const error = new Error(terminal.error?.message ?? `Codex turn ended with status ${terminal.status}`);
        // A failed turn stays failed. Briefly collect late billing evidence.
        if (reviewOnly && !usage && isTerminalFailure(terminal.status)) {
          failureMeter ??= setTimeout(() => abortWait(error), 250);
        } else abortWait(error);
      } else if (terminal && message && usage) {
        finish();
      } else if (allowUnmeteredCompletion && terminal && message && !usageTimer) {
        // Keep the verified result if a final token notification is lost or delayed.
        usageTimer = setTimeout(finish, 50);
      } else if (allowUnmeteredCompletion && persistent && accepted && !recoveryTimer &&
          ((terminal && !message) || (!terminal && message && usage))) {
        // A partial final notification is a cue for one read-only history check.
        recoveryTimer = setTimeout(async () => { if (await recover()) maybeFinish(); }, 75);
      }
    }
    let pressureSent = false;
    function notifyPressure(trace) {
      if (!accepted || !trace || trace.retries < 2 || pressureSent || typeof onPressure !== 'function') return;
      pressureSent = true;
      const {notices, errors, retries, lastError, httpStatus} = trace;
      // Admission bookkeeping must not interrupt the accepted turn or hold
      // the response listener. Never expose mutable trace state to the host.
      try {
        Promise.resolve(onPressure({telemetry:{notices, errors, retries, lastError, httpStatus}})).catch(() => {});
      } catch { /* best effort */ }
    }
    // One bounded summary per observed turn. Only the accepted turn's
    // summary is returned. Retry or status chatter never extends a timer.
    function note(state, method, params) {
      const now = performance.now();
      const trace = state.trace ??= { firstEventAt:now, notices:0, errors:0, retries:0 };
      trace.notices++;
      trace.lastEventAt = now;
      if (method === 'thread/tokenUsage/updated') trace.meterAt ??= now;
      if (method === 'turn/completed') trace.terminalAt ??= now;
      if (method === 'error') {
        trace.errors++;
        if (params.willRetry === true) {
          trace.retries++;
          // Measured notice times only. A retry hint is neither a billable
          // new turn nor proof of the provider's actual backoff interval.
          if (trace.retries <= 8) (trace.retryAt ??= []).push(now);
        }
        const info = providerDetails(params.error?.codexErrorInfo);
        trace.lastError = issueKind(info);
        trace.httpStatus = info?.httpStatus;
        notifyPressure(trace);
      }
    }
    function listener(event) {
      const { method, params } = event;
      if (params?.threadId !== threadId) return;
      const turnId = params.turnId ?? params.turn?.id;
      if (turnId && (turnId === previous?.turnId || (boundary && turnId !== boundary))) return;
      if (method === 'model/rerouted' || method === 'model/reroute') {
        events.push(event);
        rejectConflictingObservation('Codex rerouted the requested continuation model');
        return;
      }
      if (!turnId) return;
      const state = observed.get(turnId) ?? {};
      observed.set(turnId, state);
      if (reviewOnly) note(state, method, params);
      if (reviewOnly && outputDeltas.has(method) && typeof params.delta === 'string' && params.delta.length) {
        state.progress = true;
        state.trace.firstOutputAt ??= state.trace.lastEventAt;
        progress(turnId,state);
      } else if (method === 'thread/tokenUsage/updated') {
        events.push(event);
        state.usage = params.tokenUsage;
      } else if (method === 'turn/completed') {
        const { id, status, error } = params.turn;
        if (reviewOnly && (id !== turnId || (state.terminal && state.terminal.status !== status))) {
          rejectConflictingObservation('Mismatched Codex terminal event');
          return;
        }
        // Some transports deliver completion just before the answer/meter.
        // Cover only the first matching terminal. Never shorten remaining
        // idle time, extend the caller's hard deadline or refresh on repeats.
        if (reviewOnly && refreshOnProgress && signal && boundary === turnId &&
            !state.terminal && status === 'completed' && (!state.message || !state.usage)) {
          finalGrace = setTimeout(() => {
            finalGrace = undefined;
            if (idleExpired) rejectWait(deadline);
          }, 2_000);
        }
        state.terminal = params.turn;
        events.push({ method, params: { threadId, turn: { id, status, error } } });
      } else if (method === 'item/started' || method === 'item/completed') {
        const { item } = params;
        if (!quietItem.has(item.type)) {
          rejectConflictingObservation(`Unexpected Codex continuation item: ${item.type}`);
          child.kill();
        } else if (method === 'item/completed' && item.type === 'agentMessage') {
          if (typeof item.text === 'string' && item.text.length) {
            if (reviewOnly) state.trace.firstOutputAt ??= state.trace.lastEventAt;
            progress(turnId,state);
          }
          events.push({ method, params: { threadId, turnId, item } });
          if (state.recovered && state.message !== item.text) {
            rejectConflictingObservation('Stored and streamed coordinator answers differ');
            return;
          }
          state.message = item.text;
        }
      }
      maybeFinish();
    }
    notices.on('event', listener);
    notices.on('abort', abortWait);
    try {
      events.push({ method: 'turn/start', params: { threadId } });
      startedRequest = true;
      const started = await rpc('turn/start', {
        threadId, model, effort, outputSchema: schema,
        input: [{ type: 'text', text: messageText(request) }],
      });
      boundary = started.turn.id;
      if (reviewOnly) {
        if (typeof boundary !== 'string' || !boundary) throw new Error('Missing review turn ID');
        timer = armTimeout();
      }
      accepted = { threadId, turnId: boundary, model, effort, inputSha256: sha256(messageText(request)) };
      // A response and its notifications may arrive in the same I/O
      // chunk. Match the eventual ID before releasing a waiting sibling.
      notifyPressure(observed.get(boundary)?.trace);
      if (onAccepted) await onAccepted(accepted);
      if (reviewOnly && brokerError === eof) abortWait(eof);
      if (failure) throw failure;
      maybeFinish();
      try { await completed; }
      catch (error) {
        if (error !== deadline || !(await recover()) || failure) throw error;
      }
      if (reviewOnly && failure) throw failure;
      const { terminal, usage, message, recovered, progress: streamed, trace } = observed.get(boundary);
      if (terminal.id !== boundary) throw new Error('Mismatched Codex completed turn');
      const counters = turnCounters(usage?.last) ?? null;
      if (!counters && !allowUnmeteredCompletion) throw new Error('Invalid Codex turn token counters');
      const total = turnCounters(usage?.total);
      const lastTotal = previous?.thread_total_usage;
      const deltaCheck = lastTotal && total && counters ? Object.entries(counters).every(([key, count]) =>
        count === null || lastTotal[key] === null || total[key] === null ||
        total[key] - lastTotal[key] === count) : undefined;
      return { threadId, turnId: boundary, usage: counters, message, thread_total_usage: total,
        ...(streamed ? { streamed:true } : {}), ...(trace ? { trace } : {}),
        total_delta_matches: deltaCheck, ...(recovered ? { completion_source: 'stored_turn' } : {}) };
    } catch (error) {
      // A failed follow-up can emit the previous call's `last`, with unchanged thread totals.
      error.usage = previous && !previous.thread_total_usage ? undefined
        : failedTurnUsage(observed.get(boundary)?.usage, previous?.thread_total_usage);
      const { terminal, message, progress, trace } = observed.get(boundary) ?? {};
      if (trace) error.trace = trace;
      if (reviewOnly) error.observed = {
        progress: !!progress, answer: typeof message === 'string' && !!message, terminal: !!terminal,
      };
      error.terminalStatus = terminal?.status;
      error.recoveryBlocked = recoveryBlocked;
      error.seenAnswerSha256 = typeof message === 'string' && message ? sha256(message) : undefined;
      if (allowUnmeteredCompletion && startedRequest && !isTerminalFailure(terminal?.status)) {
        error.pendingTurn = accepted ?? { threadId, inputSha256: sha256(messageText(request)) };
      }
      events.push({ method: 'continuation/failedUsage', params: { policy: 'cumulative-delta-v1' } });
      throw error;
    } finally {
      closed = true;
      clearTimeout(timer);
      clearTimeout(finalGrace);
      clearTimeout(failureMeter);
      clearTimeout(usageTimer);
      clearTimeout(recoveryTimer);
      notices.off('event', listener);
      notices.off('abort', abortWait);
      if (!allowUnmeteredCompletion && !observed.get(boundary)?.terminal) child.kill();
    }
  }

  function storedUserText(items) {
    const user = items.filter(item => item.type === 'userMessage');
    const content = user.length === 1 && user[0].content?.length === 1 && user[0].content[0];
    return content?.type === 'text' && typeof content.text === 'string' ? content.text : undefined;
  }

  function verifyCheckpointFromTurns(checkpoint, turns, readInputs) {
    const { threadId, turnId, inputSha256, outputSha256 } = checkpoint;
    const turn = turns?.[0];
    if (turn?.id !== turnId || turn.status !== 'completed') throw new Error('The stored last turn is not the completed checkpoint');
    const items = turn.items ?? [];
    const answer = items.findLast(item => item.type === 'agentMessage');
    const text = storedUserText(items);
    if (text === undefined || sha256(text) !== inputSha256 ||
        typeof answer?.text !== 'string' || sha256(answer.text) !== outputSha256) {
      throw new Error('Stored user message or answer did not match the checkpoint');
    }
    const proof = { threadId, turnId, inputSha256, outputSha256 };
    if (readInputs) {
      proof.inputSha256s = [];
      for (const { status, items } of turns) {
        // A transcript can still list messages which the active context compacted.
        if (!items || items.some(item => item.type === 'contextCompaction')) break;
        if (status !== 'completed') continue;
        for (const item of items) {
          if (item.type !== 'userMessage' || item.content?.length !== 1) continue;
          const [content] = item.content;
          if (content?.type === 'text' && typeof content.text === 'string') proof.inputSha256s.push(sha256(content.text));
        }
      }
    }
    return proof;
  }

  async function verifyStoredCheckpoint(checkpoint, {readInputs = false} = {}) {
    const page = await rpc('thread/turns/list', { threadId: checkpoint.threadId,
      limit: readInputs ? 32 : 1, sortDirection: 'desc', itemsView: 'full' });
    return verifyCheckpointFromTurns(checkpoint, page.data, readInputs);
  }

  async function readAcceptedTurn(accepted, { observedText = () => undefined, includeFailure = false } = {}) {
    const page = await rpc('thread/turns/list', { threadId: accepted.threadId,
      limit: 1, sortDirection: 'desc', itemsView: 'full' });
    const turn = page.data?.[0];
    if (turn?.id !== accepted.turnId || !Array.isArray(turn.items) ||
        turn.items.some(item => !quietItem.has(item.type))) return;
    if (turn.status !== 'completed') {
      const text = storedUserText(turn.items);
      if (includeFailure && isTerminalFailure(turn.status) && text !== undefined && sha256(text) === accepted.inputSha256) {
        const { threadId, turnId, inputSha256 } = accepted;
        return { threadId, turnId, inputSha256, status: turn.status };
      }
      return;
    }
    const message = turn.items.findLast(item => item.type === 'agentMessage')?.text;
    const visible = observedText();
    if (typeof message !== 'string' || !message || (visible !== undefined && message !== visible)) return;
    const proof = verifyCheckpointFromTurns({ ...accepted, outputSha256: sha256(message) }, page.data, false);
    return { ...proof, message, status: 'completed' };
  }

  async function shutdown() {
    signal?.removeEventListener('abort', stop);
    child.stdin.end();
    // Descendants can keep a pipe open after the server exits. Bound both
    // graceful shutdown and the wait for the final stdio close notification.
    const kill = () => {
      try { child.kill(); } catch { /* fall through to the bounded detach */ }
    };
    const timer = setTimeout(kill, 3000);
    let detach;
    try {
      await Promise.race([exited, new Promise((_, reject) => {
        detach = setTimeout(() => {
          if (!child.killed) kill();
          const error = Object.assign(new Error('Timed out closing Codex app-server'), { code:'CODEX_CLOSE_TIMEOUT' });
          abort(error);
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref?.();
          reject(error);
        },4000);
      })]);
    } finally {
      clearTimeout(timer);
      clearTimeout(detach);
      reader.close();
    }
  }

  return {
    get usable() { return !brokerError && !draining && !child.killed; },
    async initialize() {
      await rpc('initialize', { clientInfo: { name: 'leanlink-continuation', version: '0.1.0' },
        capabilities: { experimentalApi: true } });
      write({ method: 'initialized' });
    },
    async checkWorkspaceAccount() {
      const { account } = await rpc('account/read', { refreshToken: false });
      return account?.type ?? null;
    },
    run,
    async resumeVerified(checkpoint, { readInputs = false } = {}) {
      if (!persistent || !checkpoint?.threadId || !checkpoint.turnId || !checkpoint.inputSha256 ||
          !checkpoint.outputSha256 || !checkpoint.model) throw new Error('A complete durable checkpoint is required');
      const response = await rpc('thread/resume', { threadId: checkpoint.threadId, excludeTurns: true,
        cwd, model: checkpoint.model, approvalPolicy: 'never', sandbox: 'read-only' });
      if (response.thread?.id !== checkpoint.threadId || response.thread.ephemeral !== false || response.model !== checkpoint.model) {
        throw new Error('Resumed thread identity or model differs from its checkpoint');
      }
      const proof = await verifyStoredCheckpoint(checkpoint, { readInputs });
      return { ...proof, model: response.model };
    },
    async verifyActiveCheckpoint(checkpoint, { readInputs = false } = {}) {
      if (!persistent || !checkpoint?.threadId || !checkpoint.turnId || !checkpoint.inputSha256 ||
          !checkpoint.outputSha256 || !checkpoint.model) throw new Error('A complete durable checkpoint is required');
      const proof = await verifyStoredCheckpoint(checkpoint, { readInputs });
      return { ...proof, model: checkpoint.model };
    },
    async inspectAcceptedTurn(accepted, { includeFailure = false } = {}) {
      if (!persistent || !accepted?.threadId || !accepted.turnId || !accepted.model || !accepted.inputSha256) return;
      const { thread, model } = await rpc('thread/resume', { threadId: accepted.threadId, excludeTurns: true,
        cwd, model: accepted.model, approvalPolicy: 'never', sandbox: 'read-only' });
      if (thread?.id !== accepted.threadId || thread.ephemeral !== false || model !== accepted.model) return;
      // This is stored turn history. Effective model and metering need independent evidence.
      return readAcceptedTurn(accepted, { includeFailure });
    },
    close() { return closing ??= shutdown(); },
  };
}
