import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const defaultServer = join(here, 'leanlink', 'server.mjs');
const serverArg = process.argv.find(arg => arg.startsWith('--server='));
const server = serverArg ? resolve(serverArg.slice('--server='.length)) : defaultServer;

const common = { workspace: 'DSH-LLSA', run: 'workbuddy-smoke' };
const home = mkdtempDisposableSync(join(tmpdir(), 'leanlink-smoke-'));
const child = spawn(process.execPath, [server], {
  env: { ...process.env, CODEX_LEANLINK_HOME: home.path, CODEX_LEANLINK_WORKSPACE: common.workspace },
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});
const closed = new Promise(resolveExit => child.once('close', resolveExit));
let buffer = '';
const pending = new Map();
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  }
});
let stderr = '';
child.stderr.on('data', chunk => { stderr += chunk; });

let nextId = 0;
function request(method, params) {
  const id = ++nextId;
  return new Promise((resolveRequest, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 5000);
    pending.set(id, message => { clearTimeout(timer); resolveRequest(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}
async function call(name, args) {
  const response = await request('tools/call', { name, arguments: args });
  assert.equal(response.error, undefined, `call ${name} failed: ${JSON.stringify(response.error)}`);
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(response.result.isError, undefined, `call ${name} errored: ${JSON.stringify(payload)}`);
  return payload;
}

try {
  const init = await request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'workbuddy-installer', version: '1.0.0' },
  });
  assert.equal(init.result.serverInfo.name, 'leanlink');
  notify('notifications/initialized', {});

  const listed = await request('tools/list', {});
  assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), [
    'leanlink_checkpoint', 'leanlink_lookup', 'leanlink_read', 'leanlink_review', 'leanlink_submit',
  ]);
  for (const name of ['leanlink_consult', 'leanlink_begin_artifact_run', 'leanlink_review_results']) {
    const reply = await request('tools/call', { name, arguments: {} });
    assert.equal(reply.error?.code, -32602);
  }
  const outside = await request('tools/call', {
    name: 'leanlink_lookup', arguments: { ...common, workspace: 'other' },
  });
  assert.equal(JSON.parse(outside.result.content[0].text).code, 'SCOPE_MISMATCH');

  const submitted = await call('leanlink_submit', {
    ...common, opId: 's1', expectedVersion: 0, text: '安装验证输入：核对两份报告并保留出处。',
  });
  assert.equal(submitted.inputVersion, 1);

  const resultText = '结论：两份报告口径不同。证据：A 第 3 页、B 第 5 页原文。未决项：无。';
  const result = await call('leanlink_checkpoint', {
    ...common, opId: 'w1', inputVersion: 1, step: 'install-smoke', kind: 'result',
    text: resultText, summary: '安装冒烟结果',
  });
  assert.match(result.ref, /^ll1:[A-Za-z0-9_-]{22}$/);

  const found = await call('leanlink_lookup', { ...common, step: 'install-smoke' });
  assert.equal(found.entries[0].ref, result.ref);

  const read = await call('leanlink_read', { ...common, ref: result.ref });
  assert.equal(read.text, resultText);

  const reviewed = await call('leanlink_review', {
    ...common, opId: 'r1', ref: result.ref, decision: 'accepted', reason: '安装冒烟验证通过',
  });
  assert.equal(reviewed.decision, 'accepted');
  assert.deepEqual(await call('leanlink_review', {
    ...common, opId: 'r1', ref: result.ref, decision: 'accepted', reason: '安装冒烟验证通过',
  }), reviewed);
  assert.equal((await call('leanlink_lookup', common)).throughSeq, 3);

  console.log(JSON.stringify({ ok: true, server, ref: result.ref, decision: reviewed.decision }));
} finally {
  child.stdin.end();
  const stop = setTimeout(() => child.kill(), 2000);
  const exitCode = await closed;
  clearTimeout(stop);
  home.remove();
  if (stderr.trim()) console.error(`server stderr: ${stderr.trim()}`);
  assert.equal(exitCode, 0);
}
