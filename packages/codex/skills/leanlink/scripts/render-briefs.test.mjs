import assert from 'node:assert/strict';
import test from 'node:test';
import { renderBriefs } from './render-briefs.mjs';

const scan = {
  step: 'scan', goal: 'Find the origin of ID 000781', acceptance: 'Quote the source and retain approved=false',
  sources: ['src/record.mjs'], tools: ['exec_command', 'exec_command'], bounds: 'Only search and read files.',
};
const evidence = {
  step: 'evidence', goal: 'Recover the exact audit record', acceptance: 'Cite the original entry',
  sources: ['ll1:abcdefghijklmnopqrstuv'], tools: ['leanlink_read'],
};
const batch = { workspace: 'demo', run: 'review', inputVersion: 2, branches: [scan, evidence] };

test('builds independent briefs with exact references and only the named task tools', () => {
  const [left, right] = renderBriefs(batch);
  assert.equal(left.step, 'scan');
  assert.equal(right.step, 'evidence');
  assert.match(left.message, /Input v2.*Step scan/);
  assert.match(left.message, /000781/);
  assert.match(left.message, /approved=false/);
  assert.match(left.message, /Task tools — exec_command\n/);
  assert.doesNotMatch(left.message, /leanlink_read|abcdefghijklmnopqrstuv/);
  assert.match(left.message, /missing tool, why it is needed, and what remains blocked/);
  assert.match(right.message, /ll1:abcdefghijklmnopqrstuv/);
  assert.match(right.message, /Task tools — leanlink_read\n/);
  assert.doesNotMatch(right.message, /exec_command|src\/record/);
});

test('rejects an injected tool catalogue or duplicate branch name and supports no-tools work', () => {
  assert.throws(() => renderBriefs({ ...batch, catalogue: ['file_search', 'web_search'] }), /Unexpected fields/);
  assert.throws(() => renderBriefs({ ...batch, branches: [{ ...scan, tools: ['exec_command: execute shell commands'] }] }), /exact names/);
  assert.throws(() => renderBriefs({ ...batch, branches: [scan, scan] }), /Duplicate branch step/);
  const [thinking] = renderBriefs({ ...batch, branches: [{ ...scan, tools: [], sources: [] }] });
  assert.match(thinking.message, /Task tools — none\n/);
});
