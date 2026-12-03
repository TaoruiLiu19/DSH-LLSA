/** Verify installation, the LeanLink skill, and the MCP archive round-trip in an isolated Codex home. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { buildCodexMarketplace } from './build-codex-marketplace.mjs';

const codex = process.env.CODEX_BIN || 'codex';
const temporary = tmpdir();
const fixture = await mkdtemp(join(temporary, 'llsa-codex-smoke-'));
const workspace = join(fixture, 'workspace');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:CODEX_|OPENAI_|ANTHROPIC_|DEEPSEEK_|CHATGPT_)|(?:TOKEN|KEY|SECRET|CREDENTIAL|PASSWORD|PROXY)$/iu.test(key)));
Object.assign(env, { CODEX_HOME: join(fixture, 'codex'), CODEX_LEANLINK_HOME: join(fixture, 'data'),
  OPENAI_BASE_URL: 'http://127.0.0.1:1/v1', HTTPS_PROXY: 'http://127.0.0.1:1',
  HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' });

function cli(args) {
  const result = spawnSync(codex, args, { cwd: workspace, env, encoding: 'utf8', windowsHide: true, timeout: 25_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function connect() {
  const child = spawn(codex, ['app-server', '--stdio'], { cwd: workspace, env, windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'] });
  const exits = once(child, 'exit');
  exits.catch(() => {});
  let id = 0;
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  let diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-3500); });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const request = pending.get(message.id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(message.id);
    if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
    else request.resolve(message.result);
  });
  const abort = error => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  child.on('error', abort);
  child.on('exit', code => abort(new Error(`Codex exited (${code})`)));
  child.stdin.on('error', abort);
  return {
    rpc(method, params) {
      const requestId = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error(`Timed out waiting for ${method}`));
        }, 20_000);
        pending.set(requestId, { method, resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
      });
    },
    diagnostics() { return diagnostics; },
    initialized() { child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n'); },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 4000);
      try { await exits; } catch { /* Spawn errors are reported to pending requests. */ }
      finally { clearTimeout(timer); lines.close(); }
    },
  };
}

try {
  await mkdir(workspace);
  await mkdir(env.CODEX_HOME);
  await writeFile(join(env.CODEX_HOME, 'config.toml'), [
    'chatgpt_base_url = "http://127.0.0.1:1"',
    '[analytics]',
    'enabled = false',
    '',
  ].join('\n'));
  const { marketplace } = await buildCodexMarketplace(join(fixture, 'marketplace'),
    { dataHome: env.CODEX_LEANLINK_HOME, workspace: 'fixture' });
  cli(['plugin', 'marketplace', 'add', relative(workspace, marketplace), '--json']);
  const installed = cli(['plugin', 'add', 'leanlink-codex@dsh-llsa-codex', '--json']);
  const client = connect();
  try {
    await client.rpc('initialize', { clientInfo: { name: 'leanlink-smoke', version: '0.1.0' } });
    client.initialized();
    const { thread } = await client.rpc('thread/start', { cwd: workspace, ephemeral: true });
    const skills = await client.rpc('skills/list', { cwds: [workspace] });
    const discovered = skills.data.flatMap(entry => entry.skills);
    assert.ok(discovered.some(skill => skill.name === 'leanlink-codex:leanlink' && skill.enabled !== false),
      'The installed plugin must expose the LeanLink skill. Discovered: ' +
      JSON.stringify(discovered.map(skill => ({ name: skill.name, enabled: skill.enabled }))));
    const list = await client.rpc('mcpServerStatus/list', { threadId: thread.id, detail: 'toolsAndAuthOnly' });
    const server = list.data.find(server => Object.values(server.tools ?? {}).some(tool => tool.name === 'leanlink_submit'));
    assert.ok(server, 'LeanLink unavailable: ' + JSON.stringify(list.data.map(server =>
      ({ name: server.name, tools: Object.keys(server.tools ?? {}), status: server.status }))) + '\n' + installed + client.diagnostics());
    const tool = async (name, args) => {
      const result = await client.rpc('mcpServer/tool/call', { threadId: thread.id, server: server.name,
        tool: name, arguments: { workspace: 'fixture', run: 'sample', ...args } });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      return JSON.parse(result.content.find(block => block.type === 'text').text);
    };
    const input = await tool('leanlink_submit', { expectedVersion: 0, opId: 'input-one', text: 'Verify the original value.' });
    const exact = '{"id":"000781","approved":false,"note":"核对完成"}';
    const step = await tool('leanlink_checkpoint', { inputVersion: input.inputVersion, opId: 'step-one',
      step: 'verify', text: exact, kind: 'result', summary: 'Exact identifier and approval flag verified.' });
    await tool('leanlink_review', { opId: 'review-one', ref: step.ref, decision: 'accepted', reason: 'Checked against the input.' });
    const replay = await tool('leanlink_read', { ref: step.ref });
    assert.equal(replay.text, exact);
    console.log('PASS: Codex installed the local plugin and archived, reviewed, and retrieved an exact result without a model turn.');
  } finally {
    await client.close();
  }
} finally {
  const name = relative(temporary, fixture);
  assert.ok(name.startsWith('llsa-codex-smoke-') && !name.includes('..') && !isAbsolute(name));
  await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
}