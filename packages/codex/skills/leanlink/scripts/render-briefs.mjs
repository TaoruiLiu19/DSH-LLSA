import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function checkFields(object, allowed, label) {
  if (!object || typeof object !== 'object' || Array.isArray(object) ||
      Object.keys(object).some(key => !allowed.includes(key))) {
    throw new Error(`Unexpected fields in ${label}`);
  }
}

function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${label}`);
  return value;
}

function list(value, label) {
  if (!Array.isArray(value)) throw new Error(`Expected a list for ${label}`);
  return value.map(item => text(item, label));
}

export function renderBriefs(input) {
  checkFields(input, ['workspace', 'run', 'inputVersion', 'branches'], 'batch');
  const workspace = text(input.workspace, 'workspace');
  const run = text(input.run, 'run');
  const { inputVersion, branches } = input;
  if (!Number.isSafeInteger(inputVersion) || inputVersion < 1) throw new Error('Expected a saved input version');
  if (!Array.isArray(branches) || !branches.length) throw new Error('Expected at least one branch');

  const steps = new Set();
  return branches.map(branch => {
    checkFields(branch, ['step', 'goal', 'acceptance', 'sources', 'tools', 'bounds'], 'branch');
    const step = text(branch.step, 'step');
    if (steps.has(step)) throw new Error(`Duplicate branch step: ${step}`);
    steps.add(step);

    const sources = list(branch.sources, 'sources');
    const tools = list(branch.tools, 'tools');
    if (tools.some(name => !/^[A-Za-z0-9_.:-]+$/u.test(name))) throw new Error('Tools must be exact names');
    const message = [
      `Workspace ${workspace} | Run ${run} | Input v${inputVersion} | Step ${step}`,
      `Goal — ${text(branch.goal, 'goal')}`,
      `Accept when — ${text(branch.acceptance, 'acceptance')}`,
      ...sources.map(source => `Source — ${source}`),
      ...(branch.bounds === undefined ? [] : [`Scope — ${text(branch.bounds, 'bounds')}`]),
      `Task tools — ${[...new Set(tools)].join(', ') || 'none'}`,
      'Return findings, evidence, and unchecked items. If blocked, report the missing tool, why it is needed, and what remains blocked.',
    ].join('\n');
    return { step, message };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(renderBriefs(JSON.parse(readFileSync(0, 'utf8')))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
