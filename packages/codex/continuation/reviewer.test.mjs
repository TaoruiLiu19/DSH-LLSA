import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { reviewOnce, sanitizeTelemetry } from './reviewer.mjs';
import { isProviderCode, isProviderHttpStatus } from './provider-code.mjs';

const request = { brief: '核对材料。', model: 'gpt-6.2-sol', effort: 'medium' };
const counters = { inputTokens: 105, cachedInputTokens: 90, outputTokens: 12,
  reasoningOutputTokens: 5, cacheWriteInputTokens: 0 };
const usage = { input_tokens: 105, cached_input_tokens: 90, output_tokens: 12,
  reasoning_output_tokens: 5, cache_write_input_tokens: 0 };

function fixture({ model = request.model, servers = [], account = 'chatgpt', answer = '{"answer":"通过"}',
  sandbox = 'readOnly', provider = 'leanlink_https',
  last = counters, total = counters, status = 'completed', unexpected, onStart, onAccount, onRequest, onTools, onClose } = {}) {
  const calls = [], sessions = [];
  function spawnProcess(cmd, args, options) {
    assert.equal(cmd, 'codex');
    const threadId = 'review-' + sessions.length, turnId = 'only';
    sessions.push({ args, options, contents: readdirSync(options.cwd) });
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { child.killed = true; child.stdin.end(); },
    });
    sessions.at(-1).child=child;
    options.signal.addEventListener('abort', () => {
      child.kill();
      child.emit('error', new Error('stopped'));
    }, { once: true });
    child.stdin.on('finish', () => onClose ? onClose(() => child.emit('close', 0),child) : child.emit('close', 0));
    const send = value => child.stdout.write(JSON.stringify(value) + '\n');
    const emit = (method, data) => send({ method, params: { threadId, turnId, ...data } });
    child.stdin.on('data', bytes => {
      const { id, method, params } = JSON.parse(bytes);
      calls.push({ method, params });
      if (method === 'initialize') send({ id, result: {} });
      else if (method === 'account/read') {
        if (onAccount) return onAccount(() => send({id,result:{account:{type:'chatgpt'}}}), error => send({id,error}));
        const value = Array.isArray(account) ? account.shift() : account;
        if (value === 'error') send({ id, error: { message: 'unavailable' } });
        else send({ id, result: { account: value == null ? null : { type: value } } });
      }
      else if (method === 'thread/start') send({ id, result: { thread: { id: threadId, ephemeral: true }, model,
        sandbox: { type: sandbox }, approvalPolicy: 'never', modelProvider: provider } });
      else if (method === 'mcpServerStatus/list') {
        if (onTools) return onTools(() => send({ id, result: { data: servers } }));
        send({ id, result: { data: servers } });
      }
      else if (method === 'turn/start') {
        if (onRequest) return onRequest({accept: () => send({id,result:{turn:{id:turnId}}}), emit, send});
        send({ id, result: { turn: { id: turnId } } });
        if (onStart) return onStart();
        if (unexpected === 'reroute') emit('model/rerouted', {});
        else if (unexpected) emit('item/started', { item: { type: unexpected } });
        emit('item/completed', { item: { type: 'agentMessage', text: answer } });
        emit('thread/tokenUsage/updated', { tokenUsage: { last, total } });
        emit('turn/completed', { turn: { id: turnId, status, error: { message: 'SECRET' } } });
      }
    });
    return child;
  }
  return { spawnProcess, sessions, calls, turns: () => calls.filter(call => call.method === 'turn/start') };
}

test('two independent one-shot reviews use empty workspaces and only the supplied evidence', async () => {
  const mock = fixture({ servers: [{ name: 'node_repl', runtimeStatus: 'disabled', tools: {} }] });
  const replies = await Promise.all([request.brief, 'b'].map(brief => reviewOnce({ ...request, brief }, mock)));
  assert.deepEqual(replies.map(({telemetry,...reply})=>{
    assert.equal(telemetry.meter,'valid');
    assert.equal(telemetry.notices,3);
    assert.equal(telemetry.retries,0);
    assert.equal(telemetry.account[0].kind,'ok');
    assert(telemetry.setupMs<=telemetry.admissionMs && telemetry.admissionMs<=telemetry.elapsedMs);
    assert(telemetry.firstEventMs<=telemetry.firstOutputMs && telemetry.terminalMs<=telemetry.lastEventMs);
    assert(telemetry.meterMs<=telemetry.elapsedMs);
    return reply;
  }).toSorted((a, b) => a.threadId.localeCompare(b.threadId)), [0, 1].map(index => ({
    text: '通过', usage, threadId: 'review-' + index, turnId: 'only',
  })));
  assert.equal(new Set(mock.sessions.map(s => s.options.cwd)).size, 2);
  for (const { options, args, contents } of mock.sessions) {
    assert.deepEqual(contents, []);
    assert.equal(existsSync(options.cwd), false);
    for (const setting of ['features.shell_tool=false', 'features.apps=false', 'features.plugins=false',
      'features.hooks=false', 'features.unified_exec=false', 'features.multi_agent=false',
      'features.multi_agent_v2=false', 'agents.enabled=false', 'mcp_servers={}', 'mcp_servers.node_repl.enabled=false', 'project_doc_max_bytes=0',
      'skills.include_instructions=false', 'web_search="disabled"']) assert.ok(args.includes(setting), setting);
    assert.equal(options.env.CODEX_THREAD_ID, undefined);
  }
  for (const { params } of mock.calls.filter(c => c.method === 'thread/start')) {
    assert.equal(params.ephemeral, true);
    assert.equal(params.sandbox, 'read-only');
    assert.equal(params.approvalPolicy, 'never');
  }
  assert.equal(mock.turns().length, 2);
  for (const [index, brief] of [request.brief, 'b'].entries()) {
    const turn = mock.turns().find(c => c.params.threadId === replies[index].threadId);
    assert.deepEqual(turn.params.input, [{ type: 'text', text: brief }]);
  }
  assert.equal(mock.turns()[0].params.outputSchema.additionalProperties, false);
});

test('rejects oversized evidence, cancellation, model mismatch, external tools and API login before billing', async () => {
  for (const scenario of [{ brief: '审'.repeat(10923) }, { signal: AbortSignal.abort() },
    { model: 'other' }, { sandbox: 'dangerFullAccess' }, { provider: 'other' },
    { servers: [{ name: 'leanlink' }] }, { account: 'apiKey' },
    { servers: [{ runtimeStatus: 'ready', tools: {} }] },
    { servers: [{ runtimeStatus: 'disabled', tools: { exec: {} } }] }]) {
    const mock = fixture(scenario);
    await assert.rejects(reviewOnce({ ...request, brief: scenario.brief ?? request.brief, signal: scenario.signal }, mock),
      error => error.started === false && !error.usage);
    assert.equal(mock.turns().length, 0);
  }
});

test('a transient account lookup can recover before the only inference', async () => {
  const mock = fixture({ account: ['error','chatgpt'] });
  await reviewOnce(request, mock);
  assert.equal(mock.calls.filter(c=>c.method === 'account/read').length, 2);
  assert.equal(mock.turns().length, 1);
});

test('an RPC failure is not evidence of a signed-out account', async () => {
  for (const [responses,issue,reads] of [
    [['error',null,'chatgpt'],undefined,3],
    [['error',null,null],'unavailable',3],
    [['error','apiKey','chatgpt'],'identity',2],
  ]) {
    const mock=fixture({account:responses});
    if (issue) await assert.rejects(reviewOnce(request,mock), e=>
      e.accountIssue===issue && e.stage==='account' && !e.started && !e.setupRetryable);
    else await reviewOnce(request,mock);
    assert.equal(mock.calls.filter(c=>c.method==='account/read').length,reads);
    assert.equal(mock.sessions.length,1);
    assert.equal(mock.turns().length,issue?0:1);
  }
});

test('two account transport failures reconnect once without repeating inference', async () => {
  const mock = fixture({account:['error','error','chatgpt']});
  const answer=await reviewOnce(request,mock);
  assert.equal(answer.threadId,'review-1');
  assert.deepEqual(answer.telemetry.account.map(row=>row.kind),['rpc','rpc','ok']);
  assert.equal(mock.sessions.length,2);
  assert.equal(mock.turns().length,1);
  assert.equal(mock.calls.filter(c=>c.method==='thread/start').length,1);
  assert.ok(mock.sessions.every(s=>!existsSync(s.options.cwd)));
});

test('persistent transport errors stop after the new connection, with no paid request', async () => {
  const mock=fixture({account:'error'});
  await assert.rejects(reviewOnce(request,mock), e=>e.stage==='account' && e.accountIssue==='transport' && !e.started && !e.setupRetryable);
  assert.equal(mock.sessions.length,2);
  assert.equal(mock.turns().length,0);
  assert.equal(mock.calls.filter(c=>c.method==='account/read').length,3);
});

test('an unavailable account fails closed after two reads, a wrong identity after one', async () => {
  for (const [account, reads] of [[[null,null,'chatgpt'],2], [['apiKey','chatgpt'],1]]) {
    const mock = fixture({ account });
    await assert.rejects(reviewOnce(request, mock), e=>e.stage==='account' && !e.started && !e.setupRetryable);
    assert.equal(mock.calls.filter(c=>c.method === 'account/read').length, reads);
    assert.equal(mock.turns().length, 0);
  }
});

test('rejects unexpected actions, model changes and inconsistent accounting without replay', async () => {
  const invalid = { ...counters, cacheWriteInputTokens: 16 };
  for (const scenario of [{ unexpected: 'mcpToolCall' }, { unexpected: 'reroute' },
    { total: null }, { total: { ...counters, inputTokens: 106 } }, { last: invalid, total: invalid }]) {
    const mock = fixture(scenario);
    await assert.rejects(reviewOnce(request, mock), error =>
      error.started === true && (!!scenario.unexpected || !error.usage));
    assert.equal(mock.turns().length, 1);
  }
});

test('retains reconciled usage on failure, never exposes raw errors or malformed output', async () => {
  for (const scenario of [{ status: 'failed' }, { answer: 'SECRET' }, { answer: '{"answer":""}' },
    { answer: '{"answer":"ok","other":"SECRET"}' }]) {
    const mock = fixture(scenario);
    await assert.rejects(reviewOnce(request, mock), error => {
      assert.equal(error.started, true);
      assert.deepEqual(error.usage, usage);
      assert.doesNotMatch(error.message, /SECRET/);
      return true;
    });
    assert.equal(mock.turns().length, 1);
  }
});

test('cancellation after submission terminates the worker and marks possible spend', async () => {
  const controller = new AbortController();
  const mock = fixture({ onStart: () => controller.abort() });
  await assert.rejects(reviewOnce({ ...request, signal: controller.signal }, mock),
    error => error.started && error.accepted && error.threadId === 'review-0' && error.turnId === 'only' &&
      error.reason === 'cancelled' && !error.usage && /cancelled/.test(error.message));
  assert.equal(mock.turns().length, 1);
  assert.equal(existsSync(mock.sessions[0].options.cwd), false);
});

// Drive both the global AbortSignal clock and the RPC timers. Never launch
// a signed-in process or sleep through a minute-long deadline in these tests.
for (const { name, timeout, setup, ack, wait } of [
  {name:'the full 80s after acceptance, including a delayed acknowledgement', setup:17_000,ack:7_000,wait:80_000},
  {name:'the 110s overall bound after late admission', setup:18_000,ack:18_000,wait:74_000},
  {name:'a caller retaining the former 105s bound', timeout:105_000,setup:18_000,ack:18_000,wait:69_000},
  {name:'an explicit end-to-end caller budget', timeout:2_000,setup:1_100,ack:800,wait:100},
]) {
  test('review deadline respects '+name, async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const total = timeout ?? 110_000;
    t.mock.method(AbortSignal,'timeout',ms=>{
      assert.equal(ms,total);
      const c=new AbortController();
      setTimeout(()=>c.abort(new DOMException('elapsed','TimeoutError')),ms);
      return c.signal;
    });
    const login=Promise.withResolvers(), admission=Promise.withResolvers(), accepted=Promise.withResolvers();
    const mock=fixture({onAccount:login.resolve,onRequest:admission.resolve});
    const work=reviewOnce(request,{...mock,timeout,onAccepted:accepted.resolve});
    const checked=assert.rejects(work,e=>{
      assert.equal(e.stage,'stopped');
      assert.equal(e.reason,'deadline');
      assert.equal(e.started,true);
      assert.equal(e.accepted,true);
      assert.equal(e.threadId,'review-0');
      assert.equal(e.turnId,'only');
      assert.deepEqual(e.usage,usage);
      assert.equal(e.setupRetryable,false);
      assert.doesNotMatch(e.message+JSON.stringify(e),/SECRET|核对材料/);
      return true;
    });
    const authorize=await login.promise;
    t.mock.timers.tick(setup);
    authorize();
    const {accept,emit}=await admission.promise;
    t.mock.timers.tick(ack);
    accept();
    await accepted.promise;
    emit('item/completed',{item:{type:'agentMessage',text:'SECRET'}});
    emit('thread/tokenUsage/updated',{tokenUsage:{last:counters,total:counters}});
    t.mock.timers.tick(wait-1);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(mock.sessions[0].options.signal.aborted,false);
    assert.ok(existsSync(mock.sessions[0].options.cwd));
    t.mock.timers.tick(1);
    await checked;
    assert.equal(mock.turns().length,1);
    assert.equal(existsSync(mock.sessions[0].options.cwd),false);
  });
}

test('cancellation before admission preserves only confirmed IDs and never charges guessed usage',async()=>{
  for(const sent of [false,true]){
    const stop=new AbortController();
    const cancel=()=>stop.abort(new Error('SECRET'));
    const mock=fixture(sent?{onRequest:cancel}:{onTools:cancel});
    await assert.rejects(reviewOnce({...request,signal:stop.signal},mock),e=>{
      assert.equal(e.started,sent);
      assert.equal(e.accepted,false);
      assert.equal(e.threadId,'review-0');
      assert.equal(e.turnId,undefined);
      assert.equal(e.reason,'cancelled');
      assert.equal(e.usage,undefined);
      assert.equal(e.setupRetryable,false);
      assert.doesNotMatch(e.message+JSON.stringify(e),/SECRET|核对材料/);
      return true;
    });
    assert.equal(mock.turns().length,Number(sent));
  }
});

test('only the accepted turn supplies structured service errors, without a new request',async()=>{
  const codes=['serverOverloaded','rateLimitExceeded','usageLimitExceeded','responseStreamDisconnected',
    'responseStreamConnectionFailed','responseTooManyFailedAttempts','httpConnectionFailed',
    'internalServerError','contextWindowExceeded'];
  for (const code of codes) assert(isProviderCode(code));
  for (const invalid of [null,{},['serverOverloaded'],'__proto__','serveroverloaded','serverOverloaded\n'])
    assert.equal(isProviderCode(invalid),false);
  for (const invalid of [399,600,429.1,'429',null,{}]) assert.equal(isProviderHttpStatus(invalid),false);
  for (const status of [400,429,503,599]) assert(isProviderHttpStatus(status));
  for (const [info,expected,http] of [
    ...codes.map(code=>[code,code]),
    [{httpConnectionFailed:{httpStatusCode:503,details:'SECRET'}},'httpConnectionFailed',503],
    [{responseStreamDisconnected:{httpStatusCode:429}},'responseStreamDisconnected',429],
    [{responseStreamConnectionFailed:{httpStatusCode:'429'}},'responseStreamConnectionFailed'],
    [{responseTooManyFailedAttempts:{httpStatusCode:600}},'responseTooManyFailedAttempts'],
    [{serverOverloaded:{}},'serverOverloaded'],
    [undefined],['unknown'],[{unknown:{httpStatusCode:429}}],[{serverOverloaded:'SECRET'}],
    [{httpConnectionFailed:{httpStatusCode:503},serverOverloaded:{}}], [['serverOverloaded']],
  ]) {
    const mock=fixture({onRequest:({accept,emit})=>{
      // Before admission the transport buffers events for more than one ID.
      const foreign={id:'other',status:'failed',error:{codexErrorInfo:'rateLimitExceeded'}};
      emit('turn/completed',{turnId:'other',turn:foreign});
      emit('turn/completed',{threadId:'other',turn:{...foreign,id:'only'}});
      accept();
      emit('thread/tokenUsage/updated',{tokenUsage:{last:counters,total:counters}});
      emit('turn/completed',{turn:{id:'only',status:'failed',
        error:{message:'SECRET serverOverloaded HTTP 429',codexErrorInfo:info}}});
    }});
    await assert.rejects(reviewOnce(request,mock),e=>{
      assert.equal(e.stage,'inference');
      assert.equal(e.reason,'runtime');
      assert(e.started&&e.accepted&&!e.setupRetryable);
      assert.deepEqual(e.usage,usage);
      assert.equal(e.telemetry.meter,'valid');
      assert.equal(e.providerCode,expected);
      assert.equal(e.httpStatus,http);
      assert.equal(Object.hasOwn(e,'providerCode'),expected!==undefined);
      assert.equal(Object.hasOwn(e,'httpStatus'),http!==undefined);
      assert.doesNotMatch(e.message+JSON.stringify(e),/SECRET|核对材料/);
      return true;
    });
    assert.equal(mock.turns().length,1);
  }
});

test('an unmetered overload remains an accepted failure with unknown usage',async t=>{
  const r=await admitted(t,{patient:true});
  r.emit('turn/completed',{turn:{id:'only',status:'failed',
    error:{codexErrorInfo:'serverOverloaded',message:'SECRET'}}});
  r.tick(250);
  await assert.rejects(r.result,e=>{
    assert.equal(e.providerCode,'serverOverloaded');
    assert.equal(e.usage,undefined);
    assert(e.started&&e.accepted&&!e.setupRetryable);
    assert.doesNotMatch(e.message+JSON.stringify(e),/SECRET/);
    return true;
  });
});

test('cancelled, conflicting, completed and interrupted turns never imply overload',async()=>{
  for (const caseName of ['cancelled','conflicting','completed','interrupted','duplicate']) {
    const controller=new AbortController();
    const mock=fixture({onRequest:({accept,emit})=>{
      accept();
      const turn={id:'only',status:['completed','interrupted'].includes(caseName)?caseName:'failed',
        error:{codexErrorInfo:'serverOverloaded'}};
      emit('turn/completed',{turn});
      if(caseName==='cancelled')controller.abort();
      if(caseName==='conflicting')emit('turn/completed',{turn:{id:'only',status:'completed'}});
      if(caseName==='duplicate')emit('turn/completed',{turn:{...turn,error:{codexErrorInfo:'rateLimitExceeded'}}});
      emit('item/completed',{item:{type:'agentMessage',text:'invalid JSON'}});
      emit('thread/tokenUsage/updated',{tokenUsage:{last:counters,total:counters}});
    }});
    await assert.rejects(reviewOnce({...request,signal:controller.signal},mock),e=>{
      assert.equal(e.providerCode,undefined);
      assert.equal(e.httpStatus,undefined);
      assert.equal(e.setupRetryable,false);
      return true;
    });
    assert.equal(mock.turns().length,1);
  }
});

test('a runtime failure keeps admission and never returns an inconsistent count or a raw error',async()=>{
  const mock=fixture({status:'failed',total:{...counters,inputTokens:106}});
  await assert.rejects(reviewOnce(request,mock),e=>{
    assert.equal(e.stage,'inference');
    assert.equal(e.reason,'runtime');
    assert.equal(e.started,true);
    assert.equal(e.accepted,true);
    assert.equal(e.threadId,'review-0');
    assert.equal(e.turnId,'only');
    assert.equal(e.usage,undefined);
    assert.doesNotMatch(e.message+JSON.stringify(e),/SECRET|核对材料/);
    return true;
  });
  assert.equal(mock.turns().length,1);
});

function clock(t) {
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(AbortSignal,'timeout',ms=>{
    const c=new AbortController();
    setTimeout(()=>c.abort(new DOMException('elapsed','TimeoutError')),ms);
    return c.signal;
  });
  return ms=>t.mock.timers.tick(ms);
}

async function admitted(t,{setup=0,ack=0,timeout,signal,onClose,patient,retryGrace}={}) {
  const tick=clock(t);
  const login=Promise.withResolvers(), admission=Promise.withResolvers(), accepted=Promise.withResolvers();
  const mock=fixture({onAccount:login.resolve,onRequest:admission.resolve,onClose});
  const result=reviewOnce({...request,signal},{...mock,timeout,patient,retryGrace,onAccepted:accepted.resolve});
  result.catch(()=>{});
  const authorize=await login.promise;
  tick(setup);
  authorize();
  const {accept,emit}=await admission.promise;
  tick(ack);
  accept();
  await accepted.promise;
  t.after(()=>{
    assert.equal(mock.turns().length,1);
    assert.equal(existsSync(mock.sessions[0].options.cwd),false);
  });
  const answer=()=>emit('item/completed',{item:{type:'agentMessage',text:'{"answer":"通过"}'}});
  const terminal=()=>emit('turn/completed',{turn:{id:'only',status:'completed'}});
  const meter=()=>emit('thread/tokenUsage/updated',{tokenUsage:{last:counters,total:counters}});
  const pulse=()=>emit('item/agentMessage/delta',{delta:'SECRET'});
  return {result,tick,emit,answer,terminal,meter,pulse,child:mock.sessions[0].child};
}

function signalRetries(r){
  for(let i=0;i<2;i++)r.emit('error',{willRetry:true,error:{codexErrorInfo:'responseStreamConnectionFailed'}});
}
test('opt-in patient grace keeps the accepted retry alive once and meters the same turn',async t=>{
  const r=await admitted(t,{patient:true,retryGrace:true});
  signalRetries(r);r.tick(245_000);r.answer();r.meter();r.terminal();
  const result=await r.result;
  assert.equal(result.telemetry.retryGraceMs,60000);
  assert.equal(result.telemetry.retries,2);
});
for(const [label,opts,notify,limit] of [
  ['hard stop',{patient:true,retryGrace:true},true,270_000],
  ['ordinary patient',{patient:true,retryGrace:false},true,210_000],
  ['no retries',{patient:true,retryGrace:true},false,210_000],
  ['explicit timeout',{patient:true,retryGrace:true,timeout:800},true,800],
])test('retry grace respects '+label,async t=>{
  const r=await admitted(t,opts);
  if(notify)signalRetries(r);
  r.tick(limit);
  await assert.rejects(r.result,e=>e.accepted && e.reason==='deadline' &&
    e.telemetry.retryGraceMs===(limit===270_000?60_000:undefined));
});

test('the final live-input guard runs after setup and cannot submit stale evidence',async()=>{
  for(const check of [()=>false,()=>{throw new Error('SECRET')},()=>Promise.resolve(true)]){
    const mock=fixture();
    const beforeSubmit=()=>{
      assert.equal(mock.calls.at(-1).method,'mcpServerStatus/list');
      return check();
    };
    await assert.rejects(reviewOnce(request,{...mock,beforeSubmit}),e=>
      e.reason==='stale' && !e.started && !e.setupRetryable && !e.accepted && !e.message.includes('SECRET'));
    assert.equal(mock.turns().length,0);
  }
});

test('first completion near the idle cutoff lets queued usage and answer arrive out of order',async t=>{
  const r=await admitted(t);
  r.tick(79_900);r.terminal();r.tick(200);r.answer();r.meter();
  assert.deepEqual((await r.result).usage,usage);
});

test('a completion at the start does not shorten the remaining idle time',async t=>{
  const r=await admitted(t);
  r.terminal();r.tick(60_000);r.answer();r.meter();
  assert.deepEqual((await r.result).usage,usage);
});

test('duplicate completions cannot renew the closing grace period',async t=>{
  const r=await admitted(t);
  r.tick(79_900);r.terminal();r.tick(1_999);r.terminal();r.tick(1);
  await assert.rejects(r.result,e=>e.reason==='deadline'&&e.deadlineKind==='idle'&&e.observed.terminal&&!e.usage);
});

test('an unrelated terminal cannot extend waiting',async t=>{
  const r=await admitted(t);
  r.tick(79_900);r.emit('turn/completed',{turnId:'other',turn:{id:'other',status:'completed'}});r.tick(100);
  await assert.rejects(r.result,e=>e.reason==='deadline'&&!e.observed.terminal);
});

test('completion grace obeys the original overall limit',async t=>{
  const r=await admitted(t,{setup:15_000,ack:15_000});
  r.tick(79_900);r.terminal();r.tick(100);
  await assert.rejects(r.result,{reason:'deadline',deadlineKind:'overall'});
});

test('a matched failed terminal retains late counters without publishing the answer',async t=>{
  const r=await admitted(t);
  r.answer();r.emit('turn/completed',{turn:{id:'only',status:'failed'}});
  r.tick(110);r.meter();
  await assert.rejects(r.result,e=>e.accepted && e.reason==='runtime' && e.usage?.input_tokens===105);
});

test('a failed terminal never turns into success or waits indefinitely for counters',async t=>{
  const r=await admitted(t);
  r.answer();r.emit('turn/completed',{turn:{id:'only',status:'interrupted'}});
  r.tick(250);
  await assert.rejects(r.result,e=>e.accepted && e.reason==='runtime' && !e.usage);
});

test('conflicting completed and failed status remains fatal',async t=>{
  const r=await admitted(t);
  r.answer();r.emit('turn/completed',{turn:{id:'only',status:'failed'}});
  r.terminal();r.meter();
  await assert.rejects(r.result,{reason:'runtime',accepted:true});
});

for(const order of ['exit-first','events-first','eof'])test('clean server shutdown preserves the verified reply, '+order,async t=>{
  const r=await admitted(t);
  if(order==='exit-first'){r.child.emit('exit',0,null);r.tick(250)}
  r.answer();r.meter();r.terminal();
  if(order==='events-first')r.child.emit('exit',0,null);
  if(order==='eof')r.child.stdout.end();
  else r.child.emit('close',0);
  const result=await r.result;
  assert.equal(result.text,'通过');
  assert.deepEqual(result.usage,usage);
});

for(const loss of ['exit','eof','nonzero','conflict','tool'])test('broken review transport never silently publishes, '+loss,async t=>{
  const r=await admitted(t,{patient:true});
  r.answer();r.meter();
  if(loss==='exit'){r.child.emit('exit',0,null);r.tick(500)}
  if(loss==='eof')r.child.stdout.end();
  if(loss==='nonzero'){r.terminal();r.child.emit('exit',1,null)}
  if(loss==='conflict'){r.child.emit('exit',0,null);r.emit('turn/completed',{turn:{id:'other',status:'completed'}})}
  if(loss==='tool'){r.child.emit('exit',0,null);r.emit('item/started',{item:{type:'mcpToolCall'}});r.terminal()}
  await assert.rejects(r.result,e=>e.reason==='runtime' && e.accepted && !e.setupRetryable);
});

test('the observed 26.619s admission can still complete 79s later without another submission',async t=>{
  // The old receipt recorded the admission time, not when the provider would have replied.
  const r=await admitted(t,{setup:15_000,ack:11_619});
  r.tick(79_000);
  r.answer();r.meter();r.terminal();
  assert.equal((await r.result).text,'通过');
});

test('patient review accepts a late, metered answer without a second submission',async t=>{
  const r=await admitted(t,{patient:true,setup:15_000,ack:11_619});
  r.tick(159_999);
  r.answer();r.meter();r.terminal();
  const result=await r.result;
  assert.equal(result.text,'通过');
  assert.deepEqual(result.usage,usage);
});

test('a silent patient turn can complete beyond the old idle cutoff without another request',async t=>{
  const r=await admitted(t,{patient:true,setup:10_000});
  r.tick(187_000);
  r.answer();r.terminal();r.meter();
  assert.equal((await r.result).text,'通过');
});

test('a silent patient turn is still bounded by 210s including setup',async t=>{
  const r=await admitted(t,{patient:true,setup:10_000});
  r.tick(200_000);
  await assert.rejects(r.result,{reason:'deadline',deadlineKind:'overall',deadlineStage:'inference',
    accepted:true,setupRetryable:false});
});

test('patient review stops at 210s including setup even while receiving matching output',async t=>{
  const r=await admitted(t,{patient:true,setup:12_000});
  r.tick(150_000);r.pulse();r.tick(47_999);r.answer();r.meter();r.tick(1);
  await assert.rejects(r.result,{reason:'deadline',deadlineKind:'overall',deadlineStage:'completion',
    usage,setupRetryable:false});
});

test('an explicit timeout takes precedence over patient mode and matching progress',async t=>{
  const r=await admitted(t,{patient:true,timeout:2_000});
  r.tick(1_990);r.pulse();r.tick(10);
  await assert.rejects(r.result,{reason:'deadline',deadlineKind:'overall',deadlineStage:'inference'});
});

test('patient review remains cancellable during the extended wait',async t=>{
  const controller=new AbortController();
  const r=await admitted(t,{patient:true,signal:controller.signal});
  r.tick(120_000);r.meter();controller.abort();
  await assert.rejects(r.result,{reason:'cancelled',accepted:true,usage,setupRetryable:false});
});

test('only matching output can extend the idle timer, never beyond the hard cap',async t=>{
  const r=await admitted(t);
  r.tick(77_000);r.pulse();
  r.tick(28_000);r.answer();r.meter();r.terminal();
  assert.deepEqual((await r.result).usage,usage);
});

test('wrong-turn, unrelated or empty deltas do not keep a stalled review alive',async t=>{
  const r=await admitted(t);
  r.tick(79_500);
  r.emit('item/agentMessage/delta',{turnId:'other',delta:'SECRET'});
  r.emit('item/agentMessage/delta',{threadId:'other',delta:'SECRET'});
  r.emit('item/agentMessage/delta',{delta:''});
  r.emit('item/unknown/delta',{delta:'SECRET'});
  r.tick(500);
  await assert.rejects(r.result,e=>{
    assert.equal(e.deadlineKind,'idle');
    assert.equal(e.deadlineStage,'inference');
    assert.deepEqual(e.observed,{progress:false,answer:false,terminal:false,usage:false});
    assert.equal(e.usage,undefined);
    assert.equal(e.setupRetryable,false);
    return true;
  });
});

test('continuous output stops at 110s, preserving matched usage without disclosing text',async t=>{
  const r=await admitted(t);
  r.tick(71_000);r.pulse();r.tick(38_999);r.pulse();r.answer();r.meter();r.tick(1);
  await assert.rejects(r.result,e=>{
    assert.equal(e.reason,'deadline');
    assert.equal(e.deadlineStage,'completion');
    assert.equal(e.deadlineKind,'overall');
    assert.deepEqual(e.observed,{progress:true,answer:true,terminal:false,usage:true});
    assert.deepEqual(e.usage,usage);
    assert.doesNotMatch(e.message+JSON.stringify(e),/SECRET|通过|核对材料/);
    return true;
  });
});

test('streaming progress cannot extend an explicit limit or replace missing usage',async t=>{
  const r=await admitted(t,{timeout:2_000});
  r.tick(1_990);r.pulse();r.answer();r.terminal();r.tick(10);
  await assert.rejects(r.result,e=>{
    assert.equal(e.reason,'deadline');
    assert.equal(e.deadlineStage,'usage');
    assert.equal(e.deadlineKind,'overall');
    assert.deepEqual(e.observed,{progress:true,answer:true,terminal:true,usage:false});
    assert.equal(e.usage,undefined);
    return true;
  });
});

test('cancellation during a streaming extension retains verified metering and never resubmits',async t=>{
  const controller=new AbortController();
  const r=await admitted(t,{signal:controller.signal});
  r.tick(78_000);r.pulse();r.tick(9_000);r.meter();controller.abort();
  await assert.rejects(r.result,e=>{
    assert.equal(e.reason,'cancelled');
    assert.equal(e.accepted,true);
    assert.deepEqual(e.usage,usage);
    assert.equal(e.deadlineStage,undefined);
    return true;
  });
});

test('a complete verified reply is not lost if only worker cleanup crosses the default deadline',async t=>{
  const cleanup=Promise.withResolvers();
  const r=await admitted(t,{setup:15_000,ack:15_000,onClose:cleanup.resolve});
  r.tick(79_900);r.answer();r.meter();r.terminal();
  const done=await cleanup.promise;
  r.tick(200);done();
  assert.equal((await r.result).text,'通过');
});

test('a stalled close cannot block a receipt forever or erase a metered timeout',async t=>{
  const cleanup=Promise.withResolvers();
  const r=await admitted(t,{onClose:(done,child)=>cleanup.resolve(child)});
  r.meter();r.tick(80_000);
  const child=await cleanup.promise;
  r.tick(4_000);
  await assert.rejects(r.result,e=>{
    assert.equal(e.deadlineKind,'idle');
    assert.equal(e.deadlineStage,'inference');
    assert.deepEqual(e.usage,usage);
    return true;
  });
  assert.ok(child.stdout.destroyed&&child.stderr.destroyed&&child.killed);
});

for(const sent of [false,true]) {
  test('a missing '+(sent?'turn acknowledgement':'tool preflight')+' stops at the RPC limit',async t=>{
    const tick=clock(t);
    const stalled=Promise.withResolvers();
    const mock=fixture(sent?{onRequest:stalled.resolve}:{onTools:stalled.resolve});
    const result=reviewOnce(request,mock);
    await stalled.promise;
    tick(20_000);
    await assert.rejects(result,e=>{
      assert.equal(e.reason,'deadline');
      assert.equal(e.stage,'stopped');
      assert.equal(e.started,sent);
      assert.equal(e.accepted,false);
      assert.equal(e.setupRetryable,false);
      assert.equal(e.deadlineKind,'rpc');
      assert.equal(e.deadlineStage,sent?'admission':'setup');
      assert.deepEqual(e.observed,{progress:false,answer:false,terminal:false,usage:false});
      return true;
    });
    assert.equal(mock.turns().length,Number(sent));
    assert.equal(existsSync(mock.sessions[0].options.cwd),false);
  });
}

test('an explicit caller deadline applies to cleanup and reports the already confirmed usage',async t=>{
  const cleanup=Promise.withResolvers();
  const r=await admitted(t,{timeout:1_000,onClose:cleanup.resolve});
  r.pulse();r.answer();r.meter();r.terminal();
  const done=await cleanup.promise;
  r.tick(1_000);done();
  await assert.rejects(r.result,e=>{
    assert.equal(e.reason,'deadline');
    assert.equal(e.deadlineKind,'overall');
    assert.equal(e.deadlineStage,'cleanup');
    assert.deepEqual(e.observed,{progress:true,answer:true,terminal:true,usage:true});
    assert.deepEqual(e.usage,usage);
    assert.doesNotMatch(e.message+JSON.stringify(e),/SECRET|通过/);
    return true;
  });
});

test('manual cancellation during teardown stops a valid response even after metering',async t=>{
  const cleanup=Promise.withResolvers(), controller=new AbortController();
  const r=await admitted(t,{signal:controller.signal,onClose:cleanup.resolve});
  r.answer();r.meter();r.terminal();
  const done=await cleanup.promise;
  controller.abort();done();
  await assert.rejects(r.result,e=>e.reason==='cancelled'&&e.usage?.input_tokens===105);
});

test('unverified counters cannot be reported as measured progress on timeout',async t=>{
  const r=await admitted(t);
  r.emit('thread/tokenUsage/updated',{tokenUsage:{last:counters,total:{...counters,inputTokens:999}}});
  r.tick(80_000);
  await assert.rejects(r.result,e=>{
    assert.equal(e.reason,'deadline');
    assert.equal(e.observed.usage,false);
    assert.equal(e.telemetry.meter,'invalid');
    assert.equal(e.telemetry.notices,1);
    assert.equal(e.usage,undefined);
    return true;
  });
});

test('only bounded diagnostic fields pass from an adapter to an archived receipt',()=>{
  const secret='https://SECRET.example/login';
  assert.equal(sanitizeTelemetry(null),undefined);
  assert.equal(sanitizeTelemetry({status:secret,notices:-1,errors:1.5,firstOutputMs:null,
    lastError:secret,account:[{kind:secret,ms:42}],rpcCode:Number.MAX_SAFE_INTEGER}),undefined);
  const valid={initMs:4,setupMs:30,admissionMs:50,elapsedMs:90,firstEventMs:49,
    lastEventMs:87,retries:1,notices:3,errors:1,meter:'missing',httpStatus:429,lastError:'overload',
    account:[{kind:'rpc',code:-32603,ms:12},{kind:'ok',ms:4}]};
  assert.deepEqual(sanitizeTelemetry({...valid,host:secret,message:secret,
    account:[{...valid.account[0],detail:secret},valid.account[1],null,{kind:'auth',ms:22}]}),valid);
  assert.deepEqual(sanitizeTelemetry({account:[{kind:'rpc',ms:4,code:secret,httpStatus:'429'}]}),
    {account:[{kind:'rpc',ms:4}]});
});

test('account RPC preserves numeric codes and safe categories, never repeats permanent failures',async()=>{
  const message='SECRET https://confidential.invalid invalid credentials';
  for(const [code,data,kind] of [
    [-32601,{},'protocol'],[-32602,{},'protocol'],[-32603,{httpStatusCode:401},'auth'],
    [-32603,{codexErrorInfo:{httpConnectionFailed:{httpStatusCode:429}}},'overload'],
    [-32603,{codexErrorInfo:'usageLimitExceeded'},'quota'],
  ]){
    let reads=0;
    const mock=fixture({onAccount:(_,fail)=>{reads++;fail({code,message,data:{...data,debug:message}})}});
    await assert.rejects(reviewOnce(request,mock),e=>{
      assert.equal(e.started,false);
      assert.equal(e.accepted,false);
      assert.equal(e.setupRetryable,false);
      assert.equal(e.telemetry.rpcCode,code);
      assert.equal(e.telemetry.lastError,kind);
      assert.equal(e.telemetry.account.length,1);
      assert.equal(e.telemetry.account[0].code,code);
      assert.equal(e.telemetry.account[0].kind,kind);
      assert(e.telemetry.account[0].ms>=0);
      assert.doesNotMatch(JSON.stringify(e)+e.message,/SECRET|confidential|credential|https/);
      return true;
    });
    assert.equal(reads,1);
    assert.equal(mock.turns().length,0);
  }
});

test('an ambiguous account RPC code is preserved on transient recovery, with one inference',async()=>{
  let attempt=0;
  const mock=fixture({onAccount:(ok,fail)=>{
    if(++attempt===1)return fail({code:-32603,message:'SECRET user data HTTP 401 serverOverloaded'});
    ok();
  }});
  const {telemetry}=await reviewOnce(request,mock);
  assert.deepEqual(telemetry.account.map(x=>[x.kind,x.code]),[['rpc',-32603],['ok',undefined]]);
  assert.doesNotMatch(JSON.stringify(telemetry),/SECRET|401|serverOverloaded/);
  assert.equal(mock.turns().length,1);
});

test('only matched retry notices are counted and retained on successful completion',async()=>{
  const mock=fixture({onRequest:({accept,emit})=>{
    const err={willRetry:true,error:{message:'SECRET',codexErrorInfo:{responseStreamConnectionFailed:{details:'SECRET'}}}};
    emit('error',{...err,turnId:'other'});
    emit('error',{...err,threadId:'other'});
    emit('error',err);
    accept();
    emit('error',{...err,willRetry:'true'});
    emit('item/completed',{item:{type:'agentMessage',text:'{"answer":"ok"}'}});
    emit('turn/completed',{turn:{id:'only',status:'completed'}});
    emit('thread/tokenUsage/updated',{tokenUsage:{last:counters,total:counters}});
  }});
  const {telemetry}=await reviewOnce(request,mock);
  assert.equal(telemetry.retries,1);
  assert.equal(telemetry.notices,5);
  assert.equal(telemetry.errors,2);
  assert.equal(telemetry.lastError,'connect');
  assert.equal(telemetry.meter,'valid');
  assert.equal(mock.turns().length,1);
  assert.doesNotMatch(JSON.stringify(telemetry),/SECRET|only|other/);
});

test('an internal retry notice is observable without extending the idle or global limit',async t=>{
  const r=await admitted(t);
  r.tick(79_999);
  r.emit('error',{willRetry:true,error:{codexErrorInfo:{httpConnectionFailed:{httpStatusCode:503}},message:'SECRET'}});
  r.tick(1);
  await assert.rejects(r.result,e=>{
    assert.equal(e.deadlineKind,'idle');
    assert.deepEqual(e.observed,{progress:false,answer:false,terminal:false,usage:false});
    assert.equal(e.telemetry.retries,1);
    assert.equal(e.telemetry.notices,1);
    assert.equal(e.telemetry.meter,'missing');
    assert.equal(e.telemetry.lastError,'overload');
    assert.equal(e.telemetry.httpStatus,503);
    assert.equal(e.providerCode,undefined);
    assert.equal(e.httpStatus,undefined);
    assert.doesNotMatch(JSON.stringify(e),/SECRET/);
    return true;
  });
});

test('no notifications and inconsistent metering are distinct despite identical timeout observations',async t=>{
  const r=await admitted(t,{patient:true});
  r.tick(210_000);
  await assert.rejects(r.result,e=>{
    assert.equal(e.telemetry.notices,0);
    assert.equal(e.telemetry.firstEventMs,undefined);
    assert.equal(e.telemetry.meter,'missing');
    assert.equal(e.telemetry.errors,0);
    assert.equal(e.telemetry.retries,0);
    return true;
  });
});

for (const patient of [false,true])test('a slow setup stops before a paid turn if there is too little time left, patient='+patient,async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  let admitted=false;
  const mock=fixture({onTools:answer=>{now=patient?150001:80001;answer()}});
  await assert.rejects(reviewOnce(request,{...mock,patient,beforeSubmit:()=>{admitted=true;return true}}),e=>{
    assert.equal(e.reason,'deadline');
    assert.equal(e.deadlineStage,'setup');
    assert.equal(e.started,false);
    assert.equal(e.accepted,false);
    assert.equal(e.telemetry.elapsedMs,now);
    assert.equal(e.telemetry.reserveMs,patient?60_000:30_000);
    assert.equal(e.telemetry.remainingMs,e.telemetry.reserveMs-1);
    return true;
  });
  assert.equal(mock.turns().length,0);
  assert.equal(admitted,false);
});

test('pressure waits for the actual admitted turn and fires once before releasing a waiting sibling',async()=>{
  for(const failure of ['sync','async']) {
    const order=[];
    const mock=fixture({onRequest:({accept,emit})=>{
      for(const id of ['foreign','only'])for(let i=0;i<3;i++)
        emit('error',{turnId:id,willRetry:true,error:{message:'SECRET',codexErrorInfo:'responseStreamDisconnected'}});
      assert.deepEqual(order,[]);
      accept();
      emit('item/completed',{item:{type:'agentMessage',text:'{"answer":"ok"}'}});
      emit('thread/tokenUsage/updated',{tokenUsage:{last:counters,total:counters}});
      emit('turn/completed',{turn:{id:'only',status:'completed'}});
    }});
    const result=await reviewOnce(request,{...mock,onAccepted:()=>order.push('accepted'),
      onPressure:value=>{
        order.push({...value.telemetry});
        value.telemetry.retries=123;
        if(failure==='sync')throw Error('subscriber only');
        return Promise.reject(Error('subscriber only'));
      }});
    assert.deepEqual(order,[{retries:3,notices:6,errors:3,lastError:'connect',httpStatus:undefined},'accepted']);
    assert.equal(result.telemetry.retries,3);
    const offsets=result.telemetry.retryOffsetsMs;
    assert.equal(offsets.length,3);
    assert.ok(offsets.every((ms,i)=>Number.isInteger(ms) && ms>=0 && ms<=result.telemetry.elapsedMs &&
      (!i || ms>=offsets[i-1])));
    assert.equal(result.text,'ok');
    assert.equal(mock.turns().length,1);
  }
});

test('post-admission pressure signals the second matched retry, never unrelated errors',async()=>{
  const ack=Promise.withResolvers(), report=[];
  const mock=fixture({onRequest:({emit,accept})=>{ack.resolve(emit);accept()}});
  const accepted=Promise.withResolvers();
  const result=reviewOnce(request,{...mock,onAccepted:accepted.resolve,onPressure:value=>report.push(value)});
  const emit=await ack.promise;
  await accepted.promise;
  emit('error',{willRetry:true,error:{message:'SECRET'}});
  emit('error',{turnId:'foreign',willRetry:true});
  emit('error',{willRetry:false});
  assert.equal(report.length,0);
  emit('error',{willRetry:true});
  assert.equal(report.length,1);
  assert.equal(report[0].telemetry.retries,2);
  emit('error',{willRetry:true});
  emit('item/completed',{item:{type:'agentMessage',text:'{"answer":"ok"}'}});
  emit('thread/tokenUsage/updated',{tokenUsage:{last:counters,total:counters}});
  emit('turn/completed',{turn:{id:'only',status:'completed'}});
  assert.equal((await result).telemetry.retries,3);
  assert.equal(report.length,1);
  assert.doesNotMatch(JSON.stringify(report),/SECRET/);
});
