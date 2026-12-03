import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const [input, output] = process.argv.slice(2);
if (!input || process.argv.length > 4) throw new Error('Usage: node bench/custom/report.mjs tasks.json [comparison.md]');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const { currency, tasks } = read(input);
if (!/^[A-Z]{3}$/.test(currency ?? '') || tasks?.length !== 3 || !Array.isArray(tasks)) {
  throw new Error('Supply exactly three tasks and an ISO currency code.');
}
const arms = { single: 'Single agent', superagent: 'SuperAgent', llsa: 'DSH-LLSA' };
const nonnegative = value => Number.isFinite(value) && value >= 0;
const escaped = value => value.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
const format = value => value.toFixed(6);
const lines = [
  '# Custom comparison',
  '',
  `All amounts are in ${currency}, using observed cache usage. Tax uses the same task’s complete single-agent estimate.`,
  '',
  '| Task | Architecture | Delivered | Score | Estimated cost | Coordination tax |',
  '| --- | --- | --- | ---: | ---: | ---: |',
];
function costFor(arm) {
  const { totalCost = null, usageFiles = [] } = arm;
  if (!Array.isArray(usageFiles) || usageFiles.some(file => typeof file !== 'string' || !file) ||
      (totalCost !== null && (!nonnegative(totalCost) || usageFiles.length))) {
    throw new Error('Supply a nonnegative totalCost or a list of usage exports.');
  }
  if (!usageFiles.length) return { complete: totalCost !== null, cost: totalCost };
  const callIds = new Set();
  let complete = true;
  let cost = null;
  for (const file of usageFiles) {
    const receipt = read(resolve(dirname(input), file));
    if (receipt.measurement !== 'usage_based_estimate_not_bill' || !Array.isArray(receipt.calls)) {
      throw new Error(`Expected a usage data export in ${file}.`);
    }
    if (!receipt.calls.length) complete = false;
    for (const { callId, estimate } of receipt.calls) {
      if (typeof callId !== 'string' || callIds.has(callId)) throw new Error(`Missing or duplicate call ID in ${file}.`);
      callIds.add(callId);
      if (estimate?.status !== 'estimated' || !nonnegative(estimate.amount)) complete = false;
      if (nonnegative(estimate?.knownAmount)) {
        if (estimate.currency !== currency) throw new Error(`Expected ${currency} in ${file}.`);
        cost = (cost ?? 0) + estimate.knownAmount;
      }
    }
  }
  return { complete, cost };
}

for (const task of tasks) {
  if (typeof task?.task !== 'string' || !task.task.trim() || !Number.isFinite(task.maxScore) || task.maxScore <= 0) {
    throw new Error('Every task needs a title and a positive maxScore.');
  }
  const attempts = Object.entries(arms).map(([key, label]) => {
    const arm = task[key];
    if (!arm || ![true, false, null].includes(arm.delivered) ||
        (arm.score !== null && (!nonnegative(arm.score) || arm.score > task.maxScore))) {
      throw new Error(`Invalid delivery or score for ${task.task} / ${label}.`);
    }
    return { ...arm, ...costFor(arm), label };
  });
  const single = attempts[0];
  for (const arm of attempts) {
    const tax = arm.complete && single.complete && single.cost > 0 ? (arm.cost / single.cost).toFixed(2) + '×' : '—';
    const cost = arm.cost === null ? '—' : (arm.complete ? '' : '≥') + format(arm.cost);
    const score = arm.score === null ? '—' : `${arm.score}/${task.maxScore}`;
    const delivery = arm.delivered === null ? '—' : arm.delivered ? 'yes' : 'no';
    lines.push(`| ${escaped(task.task)} | ${arm.label} | ${delivery} | ${score} | ${cost} | ${tax} |`);
  }
}
const markdown = lines.join('\n') + '\n';
if (output) writeFileSync(output, markdown);
else process.stdout.write(markdown);
