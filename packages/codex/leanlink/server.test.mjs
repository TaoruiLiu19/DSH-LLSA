import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Archive } from './store.mjs';
import { createPairFlow } from './flow.mjs';
import { findTool, invoke, listTools } from './tools.mjs';

const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
const key = {workspace: 'release-check', run: 'run-a'};
const initialize = {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'test', version: '1'}};

async function testHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'leanlink-test-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  return home;
}

test('workspace omission is allowed only for a pinned artifact stage', async t => {
  const home = await testHome(t);
  const unpinned = new Archive(home);
  try {
  const definition = findTool('leanlink_stage_artifact');
  assert.ok(definition.inputSchema.required.includes('workspace'));
  assert.equal(listTools(unpinned).some(tool => tool.name === definition.name), false);
  assert.ok(listTools({artifactsEnabled: true}).find(tool => tool.name === definition.name).inputSchema.required.includes('workspace'));
  const args = { run: 'run-a', inputVersion: 1, step: 'note', opId: 'stage', text: 'hello' };
  assert.throws(() => invoke(unpinned, definition, args), { code: 'INVALID_ARGUMENT', message: 'Missing argument: workspace' });
  assert.equal(Object.hasOwn(args, 'workspace'), false);
  assert.ok(definition.inputSchema.required.includes('workspace'));
  } finally {
    unpinned.close();
  }
});

function connect(t, home, pinnedWorkspace, artifactRoot, disableConsult = false) {
  const env = {...process.env, CODEX_LEANLINK_HOME: home};
  if (disableConsult) env.CODEX_LEANLINK_DISABLE_CONSULT='1';
  else delete env.CODEX_LEANLINK_DISABLE_CONSULT;
  delete env.CODEX_LEANLINK_WORKSPACE;
  delete env.CODEX_LEANLINK_ARTIFACT_ROOT;
  if (pinnedWorkspace !== undefined) env.CODEX_LEANLINK_WORKSPACE = pinnedWorkspace;
  if (artifactRoot !== undefined) env.CODEX_LEANLINK_ARTIFACT_ROOT = artifactRoot;
  const child = spawn(process.execPath, [server], {env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
  const lines = createInterface({input: child.stdout, crlfDelay: Infinity});
  const iterator = lines[Symbol.asyncIterator]();
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  let closed = false;
  t.after(async () => {
    if (!closed) {
      child.kill();
      await exited;
    }
    lines.close();
  });
  function send(data) { child.stdin.write(data); }
  async function next() {
    const line = await Promise.race([iterator.next(), exited.then(([code]) => {
      throw new Error(`LeanLink exited ${code}: ${stderr}`);
    })]);
    assert.equal(line.done, false, stderr);
    return JSON.parse(line.value);
  }
  let serial = 0;
  async function rpc(method, params, id = ++serial) {
    send(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\r\n');
    const reply = await next();
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id);
    return reply;
  }
  async function ready(version = initialize.protocolVersion, capabilities = {}) {
    const {result} = await rpc('initialize', {...initialize, protocolVersion: version, capabilities});
    assert.ok(result?.capabilities.tools);
    send('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return result.protocolVersion;
  }
  async function call(name, args, errorCode) {
    const {result, error} = await rpc('tools/call', {name: `leanlink_${name}`, arguments: {...key, ...args}});
    assert.equal(error, undefined, JSON.stringify(error));
    assert.equal(result.content.length, 1, 'Result representation is sent once');
    const data = JSON.parse(result.content[0].text);
    assert.equal(Boolean(result.isError), Boolean(errorCode), JSON.stringify(data));
    if (errorCode !== undefined) assert.equal(data.code, errorCode);
    return data;
  }
  async function close() {
    child.stdin.end();
    assert.deepEqual(await exited, [0, null], stderr);
    closed = true;
  }
  return {ready, rpc, send, next, call, close};
}

test('MCP staging uses the pinned workspace only when it is omitted', {timeout: 15_000}, async t => {
  const home = await testHome(t);
  const output = await testHome(t);
  const client = connect(t, home, key.workspace, output);
  try {
  await client.ready();
  const { result: listing } = await client.rpc('tools/list', {});
  const stage = listing.tools.find(tool => tool.name === 'leanlink_stage_artifact');
  assert.ok(stage);
  assert.equal(stage.inputSchema.required.includes('workspace'), false);
  assert.ok(stage.inputSchema.required.includes('run'));
  assert.ok(listing.tools.find(tool => tool.name === 'leanlink_review_bundle').inputSchema.required.includes('workspace'));
  await client.call('submit', {opId: 'input', expectedVersion: 0, text: 'Write a note'});
  await client.call('plan_artifacts', {inputVersion: 1, opId: 'plan', outputs: [{step: 'note', path: 'note.md'}]});
  const args = {run: key.run, inputVersion: 1, step: 'note', opId: 'stage', text: 'hello'};
  async function raw(extra) {
    const {result, error} = await client.rpc('tools/call', {name: 'leanlink_stage_artifact', arguments: extra});
    assert.equal(error, undefined);
    return {data: JSON.parse(result.content[0].text), failed: Boolean(result.isError)};
  }
  const staged = await raw(args);
  assert.equal(staged.failed, false);
  assert.equal(staged.data.status, 'staged');
  assert.equal(Object.hasOwn(args, 'workspace'), false);
  assert.deepEqual(await raw({...args, workspace: key.workspace}), staged);
  for (const [workspace, code] of [['another', 'SCOPE_MISMATCH'], [null, 'INVALID_ARGUMENT'], ['', 'INVALID_ARGUMENT']]) {
    const value = await raw({...args, workspace});
    assert.equal(value.failed, true);
    assert.equal(value.data.code, code);
  }
  const wrongRun = await raw({...args, run: 'another', opId: 'other'});
  assert.equal(wrongRun.failed, true);
  assert.equal(wrongRun.data.code, 'NOT_FOUND');
  const wrongVersion = await raw({...args, inputVersion: 2, opId: 'other'});
  assert.equal(wrongVersion.failed, true);
  assert.equal(wrongVersion.data.code, 'STALE_INPUT');
  const saved = await client.call('read', {ref: staged.data.ref});
  assert.equal(saved.text, args.text);
  } finally {
    await client.close();
  }
});

test('declared outputs are staged through MCP and delivered only after a current batch review', {timeout: 15_000}, async t => {
  const home = await testHome(t);
  const output = await testHome(t);
  const client = connect(t, home, key.workspace, output);
  await client.ready();
  const { result } = await client.rpc('tools/list', {});
  assert.ok(result.tools.some(tool => tool.name === 'leanlink_deliver_artifacts'));
  await client.call('submit', {opId: 'input', expectedVersion: 0, text: 'Create a note and evidence record'});
  const plan = {inputVersion: 1, opId: 'plan', outputs: [
    {step: 'note', path: 'note.md', checks: {headings: ['Findings']}},
    {step: 'evidence', path: 'support/evidence.json', checks: {jsonRequiredKeys: ['source']}},
  ]};
  await client.call('plan_artifacts', plan);
  const noteText = '## Findings\n\nOriginal verified text.\n';
  const evidenceText = '{"source":"record 18"}\n';
  const note = await client.call('stage_artifact', {inputVersion: 1, opId: 'note', step: 'note', text: noteText});
  const evidence = await client.call('stage_artifact', {inputVersion: 1, opId: 'evidence', step: 'evidence', text: evidenceText});
  const state = await client.call('artifact_status', {inputVersion: 1});
  assert.deepEqual(state.steps.map(step => step.status), ['staged', 'staged']);
  assert.doesNotMatch(JSON.stringify(state), /Original verified text/);
  await assert.rejects(readFile(join(output, 'note.md')), {code: 'ENOENT'});
  const saved = await client.call('read', {ref: note.ref});
  assert.equal(saved.text, noteText);
  await client.call('review', {opId: 'legacy-review', ref: note.ref, decision: 'accepted', reason: 'checked'}, 'INVALID_TARGET');
  await client.call('review_artifacts', {inputVersion: 1, opId: 'review', reviews: [note, evidence].map(({ref}) => ({
    ref, decision: 'accepted', reason: 'Checked declared structure and content',
  }))});
  const receipt = await client.call('deliver_artifacts', {inputVersion: 1, opId: 'deliver'});
  assert.equal(receipt.status, 'delivered');
  assert.equal(receipt.receipts.length, 2);
  for (const file of receipt.receipts) {
    const body = await readFile(join(output, file.path));
    assert.equal(file.sha256, createHash('sha256').update(body).digest('hex'));
    assert.equal(body.toString('utf8'), file.step === 'note' ? noteText : evidenceText);
  }
  assert.deepEqual(await client.call('deliver_artifacts', {inputVersion: 1, opId: 'deliver'}), receipt);
  await client.close();
});

test('artifact-run setup is advertised and replayable through MCP', {timeout: 15_000}, async t => {
  const client = connect(t, await testHome(t), key.workspace, await testHome(t));
  await client.ready();
  const { result } = await client.rpc('tools/list', {});
  assert.ok(result.tools.some(tool => tool.name === 'leanlink_begin_artifact_run'));
  const request = { opId: 'begin', expectedVersion: 0, text: '原始题面\r\n',
    outputs: [{ step: 'draft', path: 'draft.md', checks: { headings: ['结论'] } }] };
  const began = await client.call('begin_artifact_run', request);
  assert.equal(began.status, 'planned');
  assert.equal(began.inputVersion, 1);
  assert.deepEqual(await client.call('begin_artifact_run', request), began);
  const saved = await client.call('read', { ref: began.inputRef });
  assert.equal(saved.text, request.text);
  const staging = await client.call('stage_artifact', { opId: 'stage', inputVersion: began.inputVersion,
    step: 'draft', text: '## 结论\n文稿\n' });
  assert.equal(staging.status, 'staged');
  await client.close();
});

test('review bundles project current evidence and local patches supersede the reviewed hash', {timeout: 15_000}, async t => {
  const client = connect(t, await testHome(t), key.workspace, await testHome(t));
  await client.ready();
  await client.call('submit', {opId: 'input', expectedVersion: 0, text: 'Produce two documents'});
  const inputVersion = 1;
  await client.call('plan_artifacts', {inputVersion, opId: 'plan', outputs: [
    {step: 'a', path: 'a.md', checks: {headings: ['主题']}}, {step: 'b', path: 'b.md'},
  ]});
  const original = '## 主题\r\n待补充🙂\r\n## 其余\r\n确认保留\r\n';
  const a = await client.call('stage_artifact', {inputVersion, opId: 'a', step: 'a', text: original, summary: '待核对'});
  const b = await client.call('stage_artifact', {inputVersion, opId: 'b', step: 'b', text: '## Source\nReference\n'});
  const selections = [{ref: a.ref, sections: ['主题']}, {ref: b.ref, sections: ['Source']}];
  const snapshot = await client.call('review_bundle', {inputVersion, selections, maxBytes: 256});
  assert.equal(snapshot.items[0].sha256, a.sha256);
  assert.deepEqual(snapshot.steps.map(step => step.status), ['staged', 'staged']);
  assert.equal(snapshot.items[0].sections[0].text, '## 主题\r\n待补充🙂\r\n');
  assert.doesNotMatch(JSON.stringify(snapshot.items), /确认保留/);
  const oldRange = await client.call('review_bundle', {inputVersion, selections: [{ref: a.ref, range: {bytes: 3}}]});
  assert.equal(oldRange.items[0].range.text, '## ');
  const directRange = await client.call('read', {ref: a.ref, bytes: 3});
  assert.equal(directRange.text, '## ');
  assert.equal(directRange.readToken, oldRange.items[0].range.readToken);

  const patch = {inputVersion, opId: 'patch', baseRef: a.ref, sha256: a.sha256,
    edits: [{before: '待补充', after: '已补充'}]};
  await client.call('patch_artifact', {...patch, opId: 'wrong-hash', sha256: b.sha256}, 'ARTIFACT_PATCH_STALE');
  const revised = await client.call('patch_artifact', patch);
  assert.deepEqual(await client.call('patch_artifact', patch), revised);
  assert.notEqual(revised.sha256, a.sha256);
  const sameRange = await client.call('review_bundle', {inputVersion, selections: [{
    step: 'a', priorRef: a.ref, priorReadToken: directRange.readToken, range: {bytes: 3},
  }], maxBytes: 1});
  assert.equal(sameRange.items[0].range.status, 'unchanged');
  assert.equal(sameRange.items[0].range.priorRef, a.ref);
  assert.equal(sameRange.evidenceBytes, 0);
  await client.call('patch_artifact', {...patch, opId: 'stale'}, 'ARTIFACT_PATCH_STALE');
  await client.call('review_bundle', {inputVersion, selections}, 'INVALID_TARGET');
  assert.equal((await client.call('read', {ref: a.ref})).text, original);
  const newest = await client.call('review_bundle', {inputVersion, selections: [{step: 'a', priorRef: a.ref, sections: ['主题', '其余']}]});
  assert.equal(newest.items[0].sections[0].text, '## 主题\r\n已补充🙂\r\n');
  assert.equal(newest.items[0].sections[1].status, 'unchanged');
  assert.equal(newest.items[0].sections[1].priorRef, a.ref);
  assert.equal(Object.hasOwn(newest.items[0].sections[1], 'text'), false);
  assert.equal(newest.items[0].ref, revised.ref);
  assert.equal(newest.steps[0].summary, null);
  const status = await client.call('review_bundle', {inputVersion, selections: []});
  assert.equal(status.steps[0].ref, revised.ref);
  assert.equal(status.evidenceBytes, 0);
  assert.deepEqual(status.items, []);
  await client.call('review_bundle', {inputVersion, selections: [{step: 'a', priorRef: b.ref, sections: ['其余']}]}, 'INVALID_TARGET');
  const mixed = await client.call('review_bundle', {inputVersion, selections: [
    {step: 'a', range: {bytes: 16}}, {ref: b.ref, sections: ['Source']},
  ], maxBytes: 256});
  const page = await client.call('read', {ref: revised.ref, bytes: 16});
  assert.equal(mixed.items[0].sha256, revised.sha256);
  assert.equal(mixed.items[0].range.text, page.text);
  assert.equal(mixed.items[0].range.nextStart, page.nextStart);
  assert.equal(mixed.items[1].sections[0].text, '## Source\nReference\n');
  await client.call('review_bundle', {inputVersion, selections: [{step: 'a', range: {start: 4, bytes: 16}}]}, 'INVALID_CURSOR');
  await client.call('review_bundle', {inputVersion, selections: [{ref: a.ref, range: {bytes: 16}}]}, 'INVALID_TARGET');

  const approval = {inputVersion, opId: 'final', reviews: [revised, b].map(({ref}) => ({ref, decision: 'accepted', reason: 'Evidence checked'}))};
  const delivery = await client.call('finalize_artifacts', approval);
  assert.equal(delivery.status, 'delivered');
  assert.equal(delivery.receipts.length, 2);
  assert.deepEqual(await client.call('finalize_artifacts', approval), delivery);
  await client.close();
});

test('negotiates MCP lifecycle and distinguishes protocol and tool errors', {timeout: 15_000}, async t => {
  const client = connect(t, await testHome(t));
  assert.deepEqual((await client.rpc('ping', {}, 'health')).result, {});
  assert.equal((await client.rpc('tools/list')).error.code, -32000);
  client.send('{invalid json}\n');
  assert.equal((await client.next()).error.code, -32700);
  assert.equal((await client.rpc('initialize', {})).error.code, -32602);
  assert.equal(await client.ready('unsupported-future-version'), '2025-11-25');
  const {result} = await client.rpc('tools/list', {});
  assert.deepEqual(result.tools.map(tool => tool.name),
    ['leanlink_submit', 'leanlink_checkpoint', 'leanlink_review', 'leanlink_lookup', 'leanlink_read',
      'leanlink_review_results', 'leanlink_choose_team', 'leanlink_consult', 'leanlink_managed_pair']);
  await client.call('consult', { text: 'short', branches: [{step: 'a', brief: 'check'}] }, 'INVALID_ARGUMENT');
  await client.call('consult', { inputVersion: 1, branches: [{step: 'a', brief: 'x'}, {step: 'b', brief: 'y'}] }, 'NOT_FOUND');
  const unsupported = await client.rpc('tools/call', {name: 'leanlink_choose_team'});
  assert.deepEqual(JSON.parse(unsupported.result.content[0].text), {status: 'unavailable'});
  assert.equal((await client.rpc('tools/call', {name: 'missing'})).error.code, -32602);
  assert.equal((await client.rpc('tools/call', {name: 'leanlink_submit', arguments: []})).error.code, -32602);
  assert.equal((await client.rpc('resources/list')).error.code, -32601);
  assert.equal((await client.rpc('initialize', initialize)).error.code, -32600);
  await client.call('submit', {expectedVersion: 0}, 'INVALID_ARGUMENT');
  await client.call('submit', {expectedVersion: 0, opId: 'a', path: 'C:/secret', text: 'ok'}, 'INVALID_ARGUMENT');
  await client.call('submit', {expectedVersion: 0, opId: 'a', text: '\ud800'}, 'INVALID_ARGUMENT');
  await client.close();
});

test('MCP disabling consultation removes both paid entry points', {timeout:15_000},async t=>{
  const client=connect(t,await testHome(t),key.workspace,undefined,true);
  try{
    await client.ready();
    const {result}=await client.rpc('tools/list',{});
    for(const name of ['leanlink_consult','leanlink_managed_pair']){
      assert(!result.tools.some(tool=>tool.name===name));
      assert.equal((await client.rpc('tools/call',{name,arguments:{}})).error.code,-32602);
    }
    assert(result.tools.some(tool=>tool.name==='leanlink_review_results'));
  }finally{await client.close();}
});

test('MCP replays a completed managed pair across processes with no form or repeat delivery fields', {timeout:15_000},async t=>{
  const home=await testHome(t);
  const workspace=key.workspace;
  const input={summary:'total',left:'a',right:'b',incremental:true};
  const review=async ({step='main'})=>({
    text:step==='main'?JSON.stringify({L_ok:true,L_check:'left',L_quote:'',R_ok:true,R_check:'right',R_quote:'',final:'approved'}):'fixture-only',
    threadId:'private-thread-'+step,turnId:'private-turn-'+step,usage:{input_tokens:100,cached_input_tokens:3,output_tokens:5}
  });
  review.guarded=true;
  const flow=createPairFlow({workspace,home,review});
  try{
    const r=await flow.run({...input,structured:'auto'},{maxTurns:3});
    assert(r.deliverable);
  }finally{flow.close();}
  const client=connect(t,home,workspace);
  try{
    await client.ready();
    const {result}=await client.rpc('tools/call',{name:'leanlink_managed_pair',arguments:{workspace,action:'preview',input}});
    const r=JSON.parse(result.content[0].text);
    assert.equal(r.deliverable,true);assert.equal(r.replayed,true);assert.equal(r.newTurns,0);
    assert.equal(r.final,'approved');assert.equal(r.originalUsage.input,300);
    assert.doesNotMatch(JSON.stringify(r),/private|fixture-only|ticket|threadId|turnId/);
  }finally{await client.close();}
});

test('MCP managed previews never start work without form support or with a forged confirmation', {timeout:15_000}, async t=>{
  const home=await testHome(t);
  const client=connect(t,home,key.workspace);
  try {
    await client.ready();
    const call=args=>client.rpc('tools/call',{name:'leanlink_managed_pair',arguments:{workspace:key.workspace,...args}});
    const parsed=reply=>JSON.parse(reply.result.content[0].text);
    const preview={action:'preview',input:{summary:'sum',left:'a',right:'b',incremental:true}};
    const p=parsed(await call(preview));
    assert.equal(p.confirmation,'unavailable');
    assert.equal(p.ticket,undefined);assert.equal(p.newTurns,0);
    assert.equal(p.plannedTurns,3);assert.match(p.message,/PairFlow/);
    assert.equal(parsed(await call({action:'confirm',ticket:'f'.repeat(64),maxTurns:3})).code,'PLAN_CHANGED');
    assert.equal(parsed(await call({...preview,workspace:'other'})).code,'SCOPE_MISMATCH');
    assert.equal(parsed(await call({...preview,maxTurns:3})).code,'INVALID_ARGUMENT');
    await client.call('lookup',{run:p.run},'NOT_FOUND');
  }finally{await client.close();}
});

test('MCP pair confirmation honors decline, closed budgets and client cancellation before spend', {timeout:15_000},async t=>{
  const home=await testHome(t);
  const client=connect(t,home,key.workspace);
  try{
    await client.ready(initialize.protocolVersion,{elicitation:{form:{}}});
    const request=args=>({name:'leanlink_managed_pair',arguments:{workspace:key.workspace,...args}});
    const send=msg=>client.send(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
    const parsed=reply=>JSON.parse(reply.result.content[0].text);
    const preview=()=>client.rpc('tools/call',request({action:'preview',input:{summary:'sum',left:'first',right:'second'}})).then(parsed);
    const start=async id=>{
      const p=await preview();
      assert.equal(p.newTurns,0);
      assert.match(p.ticket,/^[a-f0-9]{64}$/u);
      const confirm={action:'confirm',ticket:p.ticket,maxTurns:p.plannedTurns};
      assert.equal(parsed(await client.rpc('tools/call',request({...confirm,maxTurns:2}))).code,'TURN_LIMIT');
      send({id,method:'tools/call',params:request(confirm)});
      const elicitation=await client.next();
      assert.equal(elicitation.method,'elicitation/create');
      assert.equal(elicitation.params.requestedSchema.properties.approve.default,false);
      assert.match(elicitation.params.message,/3 次/);
      assert.doesNotMatch(JSON.stringify(elicitation.params),/first|second/);
      return {p,confirm,formId:elicitation.id};
    };
    const first=await start('pair-a');
    assert.equal(parsed(await client.rpc('tools/call',request(first.confirm))).code,'CONSULT_BUSY');
    send({id:first.formId,result:{action:'decline'}});
    assert.equal(parsed(await client.next()).status,'cancelled');
    assert.equal(parsed(await client.rpc('tools/call',request(first.confirm))).code,'PLAN_CHANGED');
    const second=await start('pair-b');
    send({method:'notifications/cancelled',params:{requestId:'pair-b'}});
    const abort=await client.next();
    assert.equal(abort.method,'notifications/cancelled');assert.equal(abort.params.requestId,second.formId);
    send({id:second.formId,result:{action:'decline'}});
    await client.rpc('ping',{});
    assert.equal(parsed(await client.rpc('tools/call',request(second.confirm))).code,'PLAN_CHANGED');
    const third=await start('pair-c');
    send({id:third.formId,error:{code:-32601,message:'No form implementation'}});
    const unavailable=parsed(await client.next());
    assert.equal(unavailable.status,'unavailable');assert.equal(unavailable.newTurns,0);
    assert.match(unavailable.message,/PairFlow/);
    await client.call('lookup',{run:first.p.run},'NOT_FOUND');
  }finally{await client.close();}
});

test('elicits the native form and returns only the submitted selections', {timeout: 15_000}, async t => {
  const client = connect(t, await testHome(t));
  await client.ready(initialize.protocolVersion, {elicitation: {form: {}}});
  const method = 'tools/call';
  const params = {name: 'leanlink_choose_team', arguments: {firstEffort: 'high'}};
  function send(message) { client.send(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n'); }
  send({id: 'form', method, params});
  const form = await client.next();
  assert.equal(form.method, 'elicitation/create');
  assert.equal(form.params.mode, 'form');
  const fields = form.params.requestedSchema.properties;
  assert.deepEqual(Object.keys(fields), ['firstModel', 'firstEffort', 'secondModel', 'secondEffort']);
  assert.equal(fields.firstModel.default, 'gpt-6.2-sol');
  assert.equal(fields.firstEffort.default, 'high');
  assert.equal(fields.secondModel.default, 'gpt-6.1-terra');
  assert.equal(fields.secondEffort.default, 'medium');
  await client.rpc('ping', {});
  send({id: form.id, result: {action: 'accept', content: {
    firstModel: 'gpt-6.2-astra', firstEffort: 'medium', secondModel: 'gpt-6.1-terra', secondEffort: 'low',
  }}});
  const result = await client.next();
  assert.equal(result.id, 'form');
  assert.deepEqual(result.result.structuredContent, {
    status: 'selected', models: ['gpt-6.2-astra', 'gpt-6.1-terra'], efforts: ['medium', 'low'],
  });

  send({id: 'cancel-form', method, params});
  const another = await client.next();
  send({id: another.id, result: {action: 'cancel'}});
  assert.deepEqual((await client.next()).result.structuredContent, {status: 'cancelled'});
  await client.close();
});

test('returns short references and replays exact saved UTF-8 byte ranges', {timeout: 15_000}, async t => {
  const home = await testHome(t);
  const client = connect(t, home);
  assert.equal(await client.ready('2025-03-26'), '2025-03-26');
  const submittedText = '\ufeff核对\r\n输入🙂␀';
  const input = await client.call('submit', {opId: 'input-a', expectedVersion: 0, text: submittedText});
  assert.deepEqual(Object.keys(input), ['seq', 'kind', 'inputVersion', 'ref', 'bytes']);
  assert.equal(input.inputVersion, 1);
  const checkpoint = await client.call('checkpoint', {opId: 'check-a', inputVersion: 1, step: 'source', text: submittedText});
  const source = '{ "id": "000007", "approved": false, "bigId": "9007199254740993", "note": "终稿🙂" }\n';
  const result = await client.call('checkpoint', {opId: 'result-a', inputVersion: 1, step: 'source', kind: 'result', text: source, summary: '保留精确 ID'});
  await client.call('review', {opId: 'bad-review', ref: checkpoint.ref, decision: 'accepted', reason: 'done'}, 'INVALID_TARGET');
  const decision = await client.call('review', {opId: 'review-a', ref: result.ref, decision: 'accepted', reason: 'Exact field comparison.'});
  assert.deepEqual(decision, {seq: 4, kind: 'review', inputVersion: 1, ref: result.ref, step: 'source', decision: 'accepted'});
  await client.call('review', {opId: 'new-review', ref: result.ref, decision: 'rejected', reason: 'different'}, 'ALREADY_REVIEWED');
  const lookup = await client.call('lookup', {step: 'source'});
  assert.deepEqual(lookup.entries.map(item => item.kind), ['checkpoint', 'result', 'review']);
  assert.equal(lookup.entries[1].summary, '保留精确 ID');
  assert.ok(lookup.entries.every(entry => !Object.hasOwn(entry, 'text')));
  await client.close();

  const restarted = connect(t, home);
  await restarted.ready();
  assert.equal((await restarted.call('read', {ref: input.ref})).text, submittedText);
  assert.equal((await restarted.call('read', {ref: checkpoint.ref})).text, submittedText);
  assert.equal((await restarted.call('read', {ref: checkpoint.ref, bytes: 1})).nextStart, 3);
  await restarted.call('read', {ref: checkpoint.ref, start: 1}, 'INVALID_CURSOR');
  const pages = [];
  let start = 0;
  while (start !== null) {
    const page = await restarted.call('read', {ref: result.ref, start, bytes: 7});
    assert.equal(page.sha256, createHash('sha256').update(source).digest('hex'));
    assert.equal(page.bytes, Buffer.byteLength(page.text));
    assert.equal(page.totalBytes, Buffer.byteLength(source));
    pages.push(page.text);
    start = page.nextStart;
  }
  assert.equal(pages.join(''), source);
  await restarted.close();
});

test('protects input versions, retry identity and historical page boundaries', {timeout: 15_000}, async t => {
  const client = connect(t, await testHome(t));
  await client.ready();
  const oldInput = await client.call('submit', {text: 'Previous instructions', expectedVersion: 0, opId: 'start'});
  const stale = await client.call('checkpoint', {step: 'answer', kind: 'result', text: 'Result for previous instructions', inputVersion: 1, opId: 'old'});
  const firstPage = await client.call('lookup', {limit: 1});
  assert.equal(firstPage.nextAfterSeq, 1);
  assert.equal(firstPage.throughSeq, 2);
  const revision = await client.call('submit', {expectedVersion: 1, opId: 'update', text: 'Late user correction'});
  assert.equal(revision.inputVersion, 2);
  assert.deepEqual(await client.call('submit', {expectedVersion: 0, opId: 'start', text: 'Previous instructions'}), oldInput);
  await client.call('submit', {expectedVersion: 0, opId: 'start', text: 'Another task'}, 'OP_CONFLICT');
  await client.call('checkpoint', {opId: 'stale', text: 'Too late', inputVersion: 1, step: 'answer'}, 'STALE_INPUT');
  await client.call('review', {opId: 'stale-review', ref: stale.ref, decision: 'accepted', reason: 'Ignore old'}, 'STALE_INPUT');
  const history = await client.call('lookup', {throughSeq: firstPage.throughSeq, afterSeq: firstPage.nextAfterSeq});
  assert.deepEqual(history.entries.map(entry => entry.ref), [stale.ref]);
  assert.equal(history.inputVersion, 1);
  assert.equal(history.nextAfterSeq, null);
  assert.equal((await client.call('read', {ref: stale.ref})).text, 'Result for previous instructions');
  const current = await client.call('checkpoint', {opId: 'correction', text: 'Revised result', inputVersion: 2, step: 'answer', kind: 'result'});
  await client.call('review', {opId: 'rejected', ref: current.ref, decision: 'rejected', reason: 'A constraint still needs correction.'});
  const retry = await client.call('checkpoint', {opId: 'corrected', text: 'Corrected result', inputVersion: 2, step: 'answer', kind: 'result'});
  await client.call('review', {opId: 'accepted', ref: retry.ref, decision: 'accepted', reason: 'All constraints preserved.'});
  assert.equal((await client.call('lookup', {step: 'answer'})).entries.length, 5);
  await client.close();
});

test('does not resolve references outside their workspace and run', {timeout: 15_000}, async t => {
  const home = await testHome(t);
  const client = connect(t, home);
  const pinned = connect(t, home, key.workspace);
  await Promise.all([client.ready(), pinned.ready()]);
  const saved = await client.call('submit', {opId: 'create', expectedVersion: 0, text: 'Scoped record'});
  await client.call('read', {run: 'another', ref: saved.ref}, 'NOT_FOUND');
  await client.call('read', {workspace: 'another', ref: saved.ref}, 'NOT_FOUND');
  await client.call('read', {ref: '../other.txt'}, 'INVALID_ARGUMENT');
  await client.call('lookup', {workspace: '../other'}, 'INVALID_ARGUMENT');
  await pinned.call('lookup', {workspace: 'another'}, 'SCOPE_MISMATCH');
  assert.equal((await pinned.call('read', {ref: saved.ref})).text, 'Scoped record');
  await Promise.all([client.close(), pinned.close()]);
});

test('concurrent server processes serialize writes and exactly replay an operation', {timeout: 15_000}, async t => {
  const home = await testHome(t);
  const left = connect(t, home);
  const right = connect(t, home);
  await Promise.all([left.ready(), right.ready()]);
  const input = {opId: 'atomic-input', expectedVersion: 0, text: 'One input record'};
  const both = await Promise.all([left.call('submit', input), right.call('submit', input)]);
  assert.deepEqual(both[0], both[1]);
  const item = {inputVersion: 1, step: 'result', kind: 'result'};
  const [a, b] = await Promise.all([
    left.call('checkpoint', {...item, opId: 'one', text: 'one'}),
    right.call('checkpoint', {...item, opId: 'two', text: 'two'}),
  ]);
  assert.notEqual(a.ref, b.ref);
  assert.deepEqual([a.seq, b.seq].sort(), [2, 3]);
  const revise = (client, opId) => client.rpc('tools/call', {name: 'leanlink_submit', arguments: {...key, opId, expectedVersion: 1, text: opId}});
  const revisions = await Promise.all([revise(left, 'rev-a'), revise(right, 'rev-b')]);
  const matches = revisions.map(response => JSON.parse(response.result.content[0].text));
  assert.equal(matches.filter(response => response.kind === 'input' && response.inputVersion === 2).length, 1);
  assert.equal(matches.filter(response => response.code === 'VERSION_CONFLICT').length, 1);
  assert.deepEqual((await left.call('lookup', {})).entries.map(entry => entry.seq), [1, 2, 3, 4]);
  await Promise.all([left.close(), right.close()]);
});
