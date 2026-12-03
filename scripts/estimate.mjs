import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runInNewContext } from 'node:vm';
import { getEncoding } from 'js-tiktoken';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    file: { type: 'string' },
    tokenizer: { type: 'string', default: 'o200k_base' },
    'min-calls': { type: 'string', default: '1' },
    'max-calls': { type: 'string', default: '3' },
    'output-per-call': { type: 'string', default: '1024' },
    'extra-input-per-call': { type: 'string', default: '0' },
    help: { type: 'boolean' },
  },
});
if (values.help) {
  console.log('npm run estimate -- "TASK" | --file task.txt [--min-calls 1 --max-calls 3 --output-per-call 1024 --extra-input-per-call 0 --tokenizer o200k_base]');
  process.exit(0);
}
if ((values.file ? positionals.length !== 0 : positionals.length !== 1) ||
    !['o200k_base', 'cl100k_base'].includes(values.tokenizer)) {
  throw new Error('Supply one task description or --file, and a supported tokenizer. Use --help for details.');
}
const description = values.file ? readFileSync(values.file, 'utf8') : positionals[0];
if (!description.trim()) throw new Error('Task description is empty.');
const integer = (name, minimum, maximum) => {
  const value = Number(values[name]);
  if (!/^\d+$/.test(values[name]) || !Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new Error(`--${name} must be an integer in ${minimum}–${maximum}.`);
  return value;
};
const minCalls = integer('min-calls', 1, 10000);
const maxCalls = integer('max-calls', minCalls, 10000);
const outputPerCall = integer('output-per-call', 0, 10000000);
const extraInputPerCall = integer('extra-input-per-call', 0, 10000000);
const encoder = getEncoding(values.tokenizer);
const descriptionTokens = encoder.encode(description, [], []).length;

// Load the same trusted browser asset the collaboration page uses. The task is only tokenized above.
const modelSource = readFileSync(new URL('../packages/dsh-collab/src/panel/flow-model.js', import.meta.url), 'utf8');
const flowModel = runInNewContext(modelSource + '\nLeanLinkFlowModel');
function budget(calls) {
  const flow = flowModel.estimate({
    down: descriptionTokens + extraInputPerCall, up: 0, ratio: 0, overhead: 0, reuse: calls,
    hitBefore: 0, hitAfter: 0, missPrice: 0, hitPrice: 0, outputPrice: 0, generated: 0,
  });
  const reservedOutputTokens = calls * outputPerCall;
  return { calls, inputTokens: flow.beforeTokens, reservedOutputTokens, totalTokens: flow.beforeTokens + reservedOutputTokens };
}
console.log(JSON.stringify({
  measurement: 'offline_budget_not_provider_usage',
  tokenizer: values.tokenizer, descriptionTokens, extraInputPerCall, outputPerCall,
  assumption: 'Each modeled call reads the task and the supplied extra input, and reserves the supplied output budget. Add tool, system, evidence, and history tokens to extra input as needed.',
  budget: { low: budget(minCalls), high: budget(maxCalls) },
}, null, 2));
