import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const hook = fileURLToPath(new URL('./conversation.mjs', import.meta.url));

function hookFixture(t) {
  const root = resolve(tmpdir());
  const data = mkdtempSync(join(root, 'leanlink-conversation-test-'));
  t.after(() => {
    assert.equal(dirname(data), root);
    rmSync(data, { recursive: true, force: true });
  });

  function runHook(event) {
    const run = spawnSync(process.execPath, [hook], {
      input: JSON.stringify(event),
      env: { ...process.env, PLUGIN_DATA: data }, encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout ? JSON.parse(run.stdout).hookSpecificOutput.additionalContext : '';
  }
  function prompt(id, text) { return runHook({ hook_event_name: 'UserPromptSubmit', session_id: id, prompt: text }); }
  function state(id) { return JSON.parse(readFileSync(join(data, 'conversation-models', id + '.json'), 'utf8')); }
  return { data, runHook, prompt, state };
}

test('saves both models and reasoning efforts and restores them only in the same conversation', t => {
  const { data, runHook, prompt } = hookFixture(t);
  assert.equal(prompt('unrelated', '请检查代码'), '');
  assert.equal(prompt('other', '[@Other](plugin://other@market) 配置团队'), '');
  assert.deepEqual(readdirSync(data), []);
  assert.match(prompt('tag', '[@LeanLink](plugin://leanlink-codex@dsh-llsa-codex)\n配置团队'), /leanlink_choose_team/);
  assert.match(prompt('tag', 'LeanLink 默认'), /just saved/);
  assert.match(prompt('tag', '配置团队'), /Prefill the native form/);
  assert.match(prompt('tag', '强度 high medium'), /just saved/);
  const restored = prompt('tag', '分析两个独立模块');
  assert.match(restored, /leanlink-codex:leanlink/);
  assert.match(restored, /leanlink_managed_pair.*native approval.*leanlink_consult.*Never run both/);
  assert.doesNotMatch(restored, /configure-team|choose_team/);
  const setup = prompt('first', '[$leanlink-codex:configure-team](C:\\plugin\\skills\\configure-team\\SKILL.md)\n请检查代码');
  const defaultTeam = /gpt-6\.2-sol","reasoning_effort":"medium".*gpt-6\.1-terra","reasoning_effort":"medium"/;
  assert.match(setup, defaultTeam);
  assert.match(setup, /LeanLink 默认.*LeanLink 强度 <强度1> <强度2>.*LeanLink 模型 <模型ID1> <强度1> <模型ID2> <强度2>/);
  const effortHelp = /low` 适合快速扫读.*medium` 适合日常分析.*high` 适合复杂排错.*LeanLink 强度 high low/;
  assert.match(setup, effortHelp);
  assert.match(prompt('first', '用默认'), defaultTeam);
  assert.match(prompt('first', '继续分析下一项'), defaultTeam);
  assert.equal(prompt('unrelated', '继续分析下一项'), '');
  assert.deepEqual(JSON.parse(readFileSync(join(data, 'conversation-models', 'first.json'))), {
    models: ['gpt-6.2-sol', 'gpt-6.1-terra'], efforts: ['medium', 'medium'], choosing: false,
  });

  assert.match(prompt('second', '$leanlink-codex:configure-team\nLeanLink 强度 high low\n请先评审代码'), /just saved.*gpt-6\.2-sol","reasoning_effort":"high".*gpt-6\.1-terra","reasoning_effort":"low"/);
  assert.match(prompt('third', '配置团队：模型 gpt-6.2-astra gpt-6.2-sol'), /just saved.*gpt-6\.2-astra","reasoning_effort":"medium".*gpt-6\.2-sol","reasoning_effort":"medium"/);
  assert.match(prompt('first', '更换 LeanLink 模型'), effortHelp);
  assert.match(prompt('first', '模型 bad/model gpt-6.2-sol'), /Ask the user to choose/);
  assert.match(prompt('first', '模型 gpt-6.1-sol extreme gpt-6.2-astra low'), /Ask the user to choose/);
  assert.match(prompt('first', '模型 gpt-6.1-sol low gpt-6.2-astra high'), /just saved.*gpt-6\.1-sol","reasoning_effort":"low".*gpt-6\.2-astra","reasoning_effort":"high"/);
  assert.match(prompt('first', 'LeanLink 强度 high medium'), /just saved.*gpt-6\.1-sol","reasoning_effort":"high".*gpt-6\.2-astra","reasoning_effort":"medium"/);
  assert.match(prompt('first', '退出 LeanLink'), /turned off/);
  assert.equal(prompt('first', '接下去'), '');
  assert.match(prompt('second', '接下去'), /gpt-6\.2-sol","reasoning_effort":"high".*gpt-6\.1-terra","reasoning_effort":"low"/);

  const legacy = { models: ['gpt-6.1-terra', 'gpt-6.2-sol'], choosing: false };
  writeFileSync(join(data, 'conversation-models', 'legacy.json'), JSON.stringify(legacy));
  assert.match(prompt('legacy', '继续'), /gpt-6\.1-terra","reasoning_effort":"medium".*gpt-6\.2-sol","reasoning_effort":"medium"/);

  assert.match(prompt('native', '配置团队'), /Call the LeanLink tool leanlink_choose_team/);
  const selected = {status: 'selected', models: ['gpt-6.2-astra', 'gpt-6.1-terra'], efforts: ['high', 'low']};
  function finishForm(structuredContent) {
    return runHook({ hook_event_name: 'PostToolUse', session_id: 'native',
      tool_name: 'mcp__leanlink__leanlink_choose_team', tool_response: {structuredContent} });
  }
  assert.match(finishForm(selected), /confirmed and saved this team/);
  assert.match(prompt('native', '继续'), /gpt-6\.2-astra","reasoning_effort":"high".*gpt-6\.1-terra","reasoning_effort":"low"/);
  assert.match(prompt('native', '更换 LeanLink 模型'), /Prefill the native form with these saved settings/);
  assert.equal(finishForm({status: 'cancelled'}), '');
  assert.match(prompt('native', '继续'), /The saved ordered subagent settings/);
});

test('rejects incomplete model and effort commands without overwriting the previous pair', t => {
  const { prompt, state } = hookFixture(t);
  assert.match(prompt('edit', 'LeanLink 模型 custom-1 high custom-2 low'), /just saved/);
  const saved = state('edit');
  for (const name of ['high', 'HIGH', 'medium', 'low', 'xhigh', 'ultra']) {
    const answer = prompt('edit', 'LeanLink 模型 missing-partner ' + name);
    assert.match(answer, /请填全两组模型和强度.*Prefill the native form/);
    assert.deepEqual(state('edit'), { ...saved, choosing: true });
  }
  assert.match(prompt('edit', 'LeanLink 强度 high wrong'), /有效的推理强度/);
  assert.match(prompt('edit', 'LeanLink 模型 bad\/name low other high'), /模型 ID 的格式/);
  assert.equal(prompt('edit', '取消。'), '');
  assert.deepEqual(state('edit'), saved);
  assert.match(prompt('edit', '继续'), /custom-1.*high.*custom-2.*low/);
  assert.match(prompt('edit', 'LeanLink 模型 custom-a custom-b'), /just saved/);
  assert.deepEqual(state('edit'), { models: ['custom-a', 'custom-b'], efforts: ['medium', 'medium'], choosing: false });
});

test('accepts variants of explicit setup, change, cancel, and exit while preserving attached tasks', t => {
  const { prompt, state } = hookFixture(t);
  assert.match(prompt('change', '请帮我配置团队。'), /leanlink_choose_team/);
  assert.equal(prompt('change', '取消'), '');
  assert.equal(prompt('change', '继续检查'), '');
  assert.match(prompt('change', '我想配置 LeanLink 团队'), /leanlink_choose_team/);
  assert.match(prompt('change', '默认。\r\n检查两个模块'), /just saved/);
  const saved = state('change');
  for (const request of ['配置团队，检查两个模块', '更换LeanLink模型。', '调整  LeanLink  模型 ！', '$leanlink-codex:configure-team\n检查两个模块']) {
    assert.match(prompt('change', request), /Keep the requested task pending.*Prefill the native form/);
    assert.deepEqual(state('change'), { ...saved, choosing: true });
    assert.equal(prompt('change', 'LeanLink 取消配置'), '');
    assert.deepEqual(state('change'), saved);
  }
  assert.match(prompt('change', '退出 LeanLink。'), /turned off/);
  assert.equal(prompt('change', '继续'), '');
  assert.match(prompt('change', '配置团队：模型 a low b high。\n复核两项'), /just saved/);
  assert.match(prompt('change', '退出LeanLink'), /turned off/);
  assert.equal(prompt('change', '继续'), '');
});

test('asking about a command or quoting a skill does not select a team', t => {
  const { data, prompt, state } = hookFixture(t);
  for (const question of [
    '配置团队，是什么意思？', '配置团队怎么用', '配置团队 如何配置？', '解释一下 $leanlink-codex:configure-team 的用途',
    '$leanlink-codex:configure-team 的用法？', 'LeanLink 模型 有哪些？', 'LeanLink 强度 high low？',
    '退出 LeanLink 是什么意思？', '[@Other](plugin://other@market) 配置团队',
  ]) assert.equal(prompt('help', question), '', question);
  assert.deepEqual(readdirSync(data), []);
  const selected = prompt('help', 'LeanLink 默认');
  assert.doesNotMatch(selected, /configure-team|choose_team/);
  const saved = state('help');
  assert.equal(prompt('help', '配置团队，是什么意思？'), '');
  assert.deepEqual(state('help'), saved);
  const restored = prompt('help', '现在进度如何？');
  assert.match(restored, /Handle simple serial work directly.*only to branches the task needs.*Reuse current instructions/);
  assert.doesNotMatch(restored, /configure-team|choose_team/);
  assert.match(prompt('help', '配置团队，如何使用新接口？'), /Prefill the native form/);
});
