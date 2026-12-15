import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultModels, isEffortLevel, teamSettings } from '../leanlink/team.mjs';

const sessionId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u;
const pluginPrefix = /^\[@[^\]\r\n]+\]\(plugin:\/\/leanlink-codex(?:@|%40)dsh-llsa-codex\)\s*/iu;
const skillMention = /^(?:\[\$[^\]\r\n]+\]\([^\r\n)]*[/\\]configure-team[/\\]SKILL\.md\)|\$leanlink-codex:configure-team\b)/u;
const setup = /^(?:请(?:帮我|帮忙)?|帮我|我想要?)?\s*(?:配置\s*(?:LeanLink\s*)?团队|(?:更换|调整)\s*LeanLink\s*模型)(?=$|[\s，。！：,:.!？?])/iu;
const help = /^(?:[？?]|(?:请问\s*)?(?:是什么意思|什么意思|是什么|有哪些|有什么用|有何作用|(?:怎么|如何)(?:用|配置|操作|使用)|的?(?:用法|用途|含义|说明))(?:呢|啊)?[？?]?)$/u;
const exit = /^(?:退出|关闭)\s*LeanLink(?:\s*模式)?$/iu;
const cancel = /^(?:LeanLink\s*)?取消(?:配置(?:团队)?)?$/iu;
const teamTool = /^mcp__(?:plugin_.*_)?leanlink__leanlink_choose_team$/u;

function readState(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value?.models === null) return { team: null, choosing: true };
    const team = teamSettings(value?.models, value?.efforts);
    if (team) return { team, choosing: value.choosing === true };
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

function saveState(folder, file, state) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID();
  try {
    writeFileSync(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function stripEnding(text) {
  return text.trim().replace(/[。！.!]+$/u, '').trimEnd();
}

// Return null for ordinary conversation. A malformed command must leave the
// previous pair intact and ask for correction instead of silently using it.
function selectTeam(text, choosing, savedModels) {
  const explicit = /^LeanLink\s+/iu.test(text);
  if (!explicit && !choosing) return null;
  const input = explicit ? text.replace(/^LeanLink\s+/iu, '') : text;
  if (/^(?:(?:用|使用|选|选择)\s*)?默认(?:组合)?$/u.test(input)) return { team: teamSettings(defaultModels) };

  const [command, ...args] = input.split(/\s+/u);
  if (command !== '强度' && command !== '模型') return null;
  let models = savedModels ?? defaultModels;
  let efforts;
  if (command === '强度') {
    efforts = args;
  } else if (args.length === 2 && !args.some(arg => isEffortLevel(arg.toLowerCase()))) {
    // Legacy two-ID shorthand. "模型 <id> high" is an incomplete four-field reply.
    models = args;
  } else if (args.length === 4) {
    models = [args[0], args[2]];
    efforts = [args[1], args[3]];
  } else {
    return { error: '请填全两组模型和强度，或只填写两个模型 ID。' };
  }
  if (efforts && (efforts.length !== 2 || !efforts.every(isEffortLevel))) {
    return { error: '请分别填写两项有效的推理强度，例如 high low。' };
  }
  const team = teamSettings(models, efforts);
  return team ? { team } : { error: '请检查模型 ID 的格式，使用字母或数字开头，仅包含字母、数字、点、下划线和连字符。' };
}

function describeTeam({ models, efforts }) {
  return JSON.stringify(models.map((model, index) => ({ model, reasoning_effort: efforts[index] })));
}

const useSkill = 'Follow leanlink-codex:configure-team. Reuse its instructions if already in context.';
const delegation = 'Handle simple serial work directly. Multiple short checks can share one reviewer. Respect explicit overrides. Apply preferences only to branches the task needs. Reuse current instructions and verified evidence when still visible and unchanged. Follow leanlink-codex:leanlink for team requests. For an explicit LeanLink-managed final review, use leanlink_managed_pair with its preview, exact budget and native approval. For readers only, use leanlink_consult once with supported settings. Never run both. Use native workers for tool work.';
const askChoice = [
  'Call the LeanLink tool leanlink_choose_team to open the native model and reasoning-effort form in this conversation. Wait for the submitted choice before assigning subagents. If the user cancels, acknowledge the cancellation and keep the task pending.',
  `Use the following text instructions only if the form is unavailable or the user requests a custom model ID outside the form list. Ask the user to choose before assigning subagents. Show the default pair ${describeTeam(teamSettings(defaultModels))} first with the reply \`LeanLink 默认\`.`,
  'Explain how to pick a level before showing the reply formats. In Chinese, say `low` 适合快速扫读、简单核对, `medium` 适合日常分析和代码评审, and `high` 适合复杂排错、跨文件推理和边界检查. Tell the user to choose separately for each branch and start at medium when unsure.',
  'Show `LeanLink 强度 <强度1> <强度2>` and a ready-to-send example `LeanLink 强度 high low`. Say that this sets branch 1 to high and branch 2 to low. Then show `LeanLink 模型 <模型ID1> <强度1> <模型ID2> <强度2>` for full customization.',
  'Keep the requested task pending until a choice arrives. If the user already specified settings in prose, offer to save those settings with the custom reply.',
].join(' ');

function cancelSelection(folder, file, current) {
  if (!current?.choosing) return;
  if (current.team) saveState(folder, file, { ...current.team, choosing: false });
  else rmSync(file, { force: true });
}

function applyFormResult(event, folder, file) {
  if (!teamTool.test(event.tool_name ?? '') || event.tool_response?.isError) return null;
  const answer = event.tool_response?.structuredContent;
  if (answer?.status === 'cancelled') {
    cancelSelection(folder, file, readState(file));
    return null;
  }
  const team = answer?.status === 'selected' && Array.isArray(answer.efforts) && teamSettings(answer.models, answer.efforts);
  if (!team) return null;
  saveState(folder, file, { ...team, choosing: false });
  return `The user confirmed and saved this team in the form: ${describeTeam(team)}. Continue the pending task if there is one. ${delegation}`;
}

function handle(event, dataHome) {
  if (!dataHome || typeof event?.session_id !== 'string' || !sessionId.test(event.session_id)) return null;

  const folder = join(dataHome, 'conversation-models');
  const file = join(folder, event.session_id + '.json');
  if (event.hook_event_name === 'PostToolUse') return applyFormResult(event, folder, file);
  if (event.hook_event_name !== 'UserPromptSubmit' || typeof event.prompt !== 'string') return null;

  const input = stripEnding(event.prompt.trim().replace(pluginPrefix, ''));
  const current = readState(file);
  if (exit.test(input)) {
    if (!current) return null;
    rmSync(file, { force: true });
    return 'LeanLink conversation mode has been turned off by the user. Confirm that it is off.';
  }

  if (current?.choosing && cancel.test(input)) {
    cancelSelection(folder, file, current);
    return null;
  }

  // Only a leading command or explicit skill invocation starts setup. A user
  // can include a task below the choice, even while a selection is pending.
  const body = input.replace(skillMention, '').trim();
  const invoked = body !== input || setup.test(body);
  const reply = invoked ? body.replace(setup, '').replace(/^[\s，。！：,:.!]+/u, '') : input;
  const line = stripEnding(reply.split(/\r?\n/u, 1)[0]);
  const settingsQuestion = /^LeanLink\s+(?:模型|强度)\s*(.+)$/iu.exec(line);
  if ((invoked && help.test(line)) || (settingsQuestion && (help.test(settingsQuestion[1]) || /[？?]$/u.test(line)))) return null;
  const choice = selectTeam(line, invoked || current?.choosing, current?.team?.models);
  if (choice?.team) {
    saveState(folder, file, { ...choice.team, choosing: false });
    return `The user just saved these ordered subagent settings: ${describeTeam(choice.team)}. Confirm the selection and continue the pending task if there is one. ${delegation}`;
  }

  if (invoked || choice?.error || current?.choosing) {
    if (!current?.choosing) saveState(folder, file, { ...(current?.team ?? { models: null }), choosing: true });
    const issue = choice?.error ? ` Explain that nothing was changed. ${choice.error}` : '';
    const previous = current?.team ? ` Prefill the native form with these saved settings: ${describeTeam(current.team)}.` : '';
    return `${useSkill}${issue} ${askChoice}${previous}`;
  }
  if (!current) return null;
  return `The saved ordered subagent settings for delegated work are ${describeTeam(current.team)}. ${delegation}`;
}

const event = JSON.parse(readFileSync(0, 'utf8'));
const additionalContext = handle(event, process.env.PLUGIN_DATA ?? process.env.CLAUDE_PLUGIN_DATA);
if (additionalContext) {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext } }));
}
