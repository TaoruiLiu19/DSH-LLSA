/** Exercise the installed team, branch, archive and delivery workflows in an isolated Codex home. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { buildCodexMarketplace } from './build-codex-marketplace.mjs';

const codex = process.env.CODEX_BIN || 'codex';
const temporary = tmpdir();
const fixture = await mkdtemp(join(temporary, 'llsa-codex-smoke-'));
const workspace = join(fixture, 'workspace');
const teamChoice = { firstModel: 'gpt-6.2-astra', firstEffort: 'high', secondModel: 'gpt-6.1-terra', secondEffort: 'low' };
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
  let teamForm;
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-3500); });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method === 'mcpServer/elicitation/request') {
      teamForm = message.params;
      // Never authorize inference from a smoke test. Use only an explicit
      // negative answer when the server asks for a turn budget.
      const content = teamForm.requestedSchema?.properties?.approve ? {approve:false} : teamChoice;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { action: 'accept', content } }) + '\n');
      return;
    }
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
    get teamForm() { return teamForm; },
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
    { dataHome: env.CODEX_LEANLINK_HOME, workspace: 'fixture', artifactRoot: workspace });
  cli(['plugin', 'marketplace', 'add', relative(workspace, marketplace), '--json']);
  const installed = cli(['plugin', 'add', 'leanlink-codex@dsh-llsa-codex', '--json']);
  const client = connect();
  try {
    await client.rpc('initialize', { clientInfo: { name: 'leanlink-smoke', version: '0.1.0' } });
    client.initialized();
    const { thread } = await client.rpc('thread/start', { cwd: workspace, ephemeral: true });
    const skills = await client.rpc('skills/list', { cwds: [workspace] });
    const discovered = skills.data.flatMap(entry => entry.skills);
    const leanlink = discovered.find(skill => skill.name === 'leanlink-codex:leanlink' && skill.enabled !== false);
    assert.ok(leanlink,
      'The installed plugin must expose the LeanLink skill. Discovered: ' +
      JSON.stringify(discovered.map(skill => ({ name: skill.name, enabled: skill.enabled }))));
    assert.ok(discovered.some(skill => skill.name === 'leanlink-codex:configure-team' && skill.enabled !== false),
      'The installed plugin must expose the team configuration skill.');
    const list = await client.rpc('mcpServerStatus/list', { threadId: thread.id, detail: 'toolsAndAuthOnly' });
    const server = list.data.find(server => Object.values(server.tools ?? {}).some(tool => tool.name === 'leanlink_submit'));
    assert.ok(server, 'LeanLink unavailable: ' + JSON.stringify(list.data.map(server =>
      ({ name: server.name, tools: Object.keys(server.tools ?? {}), status: server.status }))) + '\n' + installed + client.diagnostics());
    const advertised = new Set(Object.values(server.tools).map(tool => tool.name));
    assert.ok(advertised.has('leanlink_consult'), 'Missing opt-in pair review tool');
    const tool = async (name, args) => {
      assert.ok(advertised.has(name), `Missing installed tool: ${name}`);
      const result = await client.rpc('mcpServer/tool/call', { threadId: thread.id, server: server.name,
        tool: name, arguments: name === 'leanlink_choose_team' ? args : { workspace: 'fixture', run: 'sample', ...args } });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      return JSON.parse(result.content.find(block => block.type === 'text').text);
    };
    const managed = await tool('leanlink_managed_pair', { run: undefined, action: 'preview',
      input: {summary:'Compare the two counts.',left:'Two rows.',right:'Three rows.',format:'structured',incremental:true} });
    assert.equal(managed.status, 'preview');
    assert.equal(managed.plannedTurns, 3);
    assert.equal(managed.newTurns, 0);
    assert.ok(managed.ticket);
    const refused = await tool('leanlink_managed_pair', {run:undefined, action:'confirm',
      ticket:managed.ticket, maxTurns:managed.plannedTurns});
    assert.deepEqual(client.teamForm?.requestedSchema?.required, ['approve']);
    assert.equal(client.teamForm.requestedSchema.properties.approve.type, 'boolean');
    assert.equal(refused.status, 'cancelled');
    assert.equal(refused.newTurns, 0);
    const inline = { run: 'short', inputVersion: 1, opId: 'fast', newRun: { text: 'Verify 0008', steps: ['id'] },
      results: [{ step: 'id', text: '0008', decision: 'accepted', reason: 'Leading zeroes preserved.' }] };
    const receipt = await tool('leanlink_review_results', inline);
    assert.deepEqual(receipt.coverage, { pending: [], rejected: [], complete: true });
    assert.deepEqual(await tool('leanlink_review_results', inline), receipt);
    assert.equal((await tool('leanlink_read', { run: 'short', ref: receipt.inputRef })).text, inline.newRun.text);
    assert.deepEqual(await tool('leanlink_lookup', { run: undefined }), { runs: [{ run: 'short', inputVersion: 1, throughSeq: 3 }] });
    const team = await tool('leanlink_choose_team', {});
    assert.equal(client.teamForm?.mode, 'form');
    assert.equal(client.teamForm.serverName, server.name);
    assert.deepEqual(client.teamForm.requestedSchema.required.toSorted(), Object.keys(teamChoice).sort());
    assert.deepEqual(team, { status: 'selected', models: [teamChoice.firstModel, teamChoice.secondModel],
      efforts: [teamChoice.firstEffort, teamChoice.secondEffort] });
    const input = await tool('leanlink_submit', { expectedVersion: 0, opId: 'input-one', text: 'Verify the original value.',
      steps: ['verify', 'scan'] });
    const fixtureBriefs = {
      workspace: 'fixture', run: 'sample', inputVersion: input.inputVersion,
      branches: [
        { step: 'verify', goal: 'Verify the stored record', acceptance: 'Recover the exact input', sources: [input.ref], tools: ['leanlink_read'] },
        { step: 'scan', goal: 'Find the fixture source', acceptance: 'Cite its path', sources: ['src/fixture.mjs'], tools: ['exec_command'] },
      ],
    };
    const rendered = spawnSync(process.execPath, [join(dirname(leanlink.path), 'scripts', 'render-briefs.mjs')], {
      cwd: workspace, env, input: JSON.stringify(fixtureBriefs), encoding: 'utf8', windowsHide: true, timeout: 5000,
    });
    assert.equal(rendered.status, 0, rendered.stderr);
    const [verification, scan] = JSON.parse(rendered.stdout);
    assert.match(verification.message, /Task tools — leanlink_read\n/u);
    assert.ok(verification.message.includes(input.ref));
    assert.ok(!verification.message.includes('exec_command'));
    assert.match(scan.message, /Task tools — exec_command\n/u);
    assert.ok(!scan.message.includes('leanlink_read'));
    const exact = '{"id":"000781","approved":false,"note":"核对完成"}';
    const step = await tool('leanlink_checkpoint', { inputVersion: input.inputVersion, opId: 'step-one',
      step: verification.step, text: exact, kind: 'result', summary: 'Exact identifier and approval flag verified.' });
    await tool('leanlink_review', { opId: 'review-one', ref: step.ref, decision: 'accepted', reason: 'Checked against the input.' });
    const replay = await tool('leanlink_read', { ref: step.ref });
    assert.equal(replay.text, exact);

    const { inputVersion } = input;
    const batch = await tool('leanlink_review_results', { inputVersion, opId: 'review-two', expectedSeq: 3, results: [
      { step: scan.step, text: 'src/fixture.mjs', decision: 'accepted', reason: 'Matched the declared fixture path.' },
    ] });
    assert.deepEqual(batch.coverage, { pending: [], rejected: [], complete: true });
    const path = 'verified.json';
    const plan = await tool('leanlink_plan_artifacts', { inputVersion, opId: 'plan',
      outputs: [{ step: 'publish', path, checks: { jsonRequiredKeys: ['id', 'approved'] } }] });
    assert.equal(plan.status, 'planned');
    const staged = await tool('leanlink_stage_artifact', { inputVersion, opId: 'stage', step: 'publish', text: exact });
    assert.equal(staged.status, 'staged');
    assert.equal(staged.sha256, createHash('sha256').update(exact).digest('hex'));
    await assert.rejects(readFile(join(workspace, path)), { code: 'ENOENT' });
    const reviewed = await tool('leanlink_review_artifacts', { inputVersion, opId: 'approve',
      reviews: [{ ref: staged.ref, decision: 'accepted', reason: 'The staged digest matches the verified record.' }] });
    assert.deepEqual(reviewed.reviews, [{ step: 'publish', ref: staged.ref, decision: 'accepted' }]);
    await assert.rejects(readFile(join(workspace, path)), { code: 'ENOENT' });
    const delivered = await tool('leanlink_deliver_artifacts', { inputVersion, opId: 'deliver' });
    assert.equal(delivered.status, 'delivered');
    assert.deepEqual(delivered.receipts, [{ step: 'publish', ref: staged.ref, path,
      bytes: Buffer.byteLength(exact), sha256: staged.sha256 }]);
    assert.equal(await readFile(join(workspace, path), 'utf8'), exact);
    console.log('PASS: Codex installed LeanLink, previewed managed review, declined the budget, selected a team, rendered scoped briefs, verified branch coverage, ' +
      'replayed an exact result, and staged, reviewed and delivered a verified file without a model turn.');
  } finally {
    await client.close();
  }
} finally {
  const name = relative(temporary, fixture);
  assert.ok(name.startsWith('llsa-codex-smoke-') && !name.includes('..') && !isAbsolute(name));
  await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
}
