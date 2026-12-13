import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openCoordinatorSession } from '../../../packages/codex/continuation/coordinator-session.mjs';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { rotation: { type: 'string', default: '0' }, 'revision-rows': { type: 'string', default: '0' },
    'dry-run': { type: 'boolean' } },
});
const revisionRows = Number(values['revision-rows']);
if (positionals.length !== (values['dry-run'] ? 0 : 1) || !['0', '1'].includes(values.rotation) ||
    !/^\d+$/u.test(values['revision-rows']) || !Number.isSafeInteger(revisionRows) || revisionRows > 1000) {
  throw new Error('Usage: node run.mjs <new-output-dir> [--rotation 0|1] [--revision-rows 0..1000] | node run.mjs --dry-run');
}
const rotation = Number(values.rotation);
const output = positionals[0] ? resolve(positionals[0]) : null;
const coordinator = resolve(dirname(fileURLToPath(import.meta.url)),
  '../../../packages/codex/continuation/coordinator-session.mjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceHash = hash(await readFile(coordinator));
const schema = {
  type: 'object', additionalProperties: false,
  properties: { amount: { type: 'integer' }, owner: { type: 'string' }, status: { type: 'string' } },
  required: ['amount', 'owner', 'status'],
};
const cases = [
  { id: 'short', rows: 20 },
  { id: 'long', rows: 900 },
];
const updates = [
  { amount: 1200, owner: 'OPS-A', status: 'hold' },
  { amount: 1340, owner: 'OPS-B', status: 'hold' },
  { amount: 1340, owner: 'OPS-B', status: 'ready' },
];
const modes = ['snapshot', 'append'];
function updateText(item, index) {
  const details = Array.from({ length: revisionRows }, (_, row) =>
    `Additional update ${index + 1} record ${row}: ${(row * 71 + index * 17) % 997} verified.\n`).join('');
  return `Authoritative update ${index + 1}: ${JSON.stringify(item)}\n` + details;
}
const orderedCases = rotation ? [...cases].reverse() : cases;
const orderedModes = round => (round + rotation) % 2 ? [...modes].reverse() : modes;
const plan = {
  model: 'gpt-6.2-sol', effort: 'high', rotation, revisionRows,
  coordinatorSha256: sourceHash,
  runnerSha256: hash(await readFile(fileURLToPath(import.meta.url))),
  methodology: 'Two independent same-thread arms per case; evidence updates revealed only when scheduled',
  scheduling: orderedCases.map(fixture => ({ case: fixture.id, initialRows: fixture.rows,
    rounds: updates.map((_, round) => ({ round: round + 1, order: orderedModes(round) })) })),
  updates: updates.map((item, index) => ({ round: index + 1, bytes: Buffer.byteLength(updateText(item, index)),
    sha256: hash(updateText(item, index)) })),
  scoring: 'All expected amount, owner, and status fields must match; every scheduled round is retained',
};
if (values['dry-run']) {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}
await mkdir(output);
await writeFile(join(output, 'plan.json'), JSON.stringify(plan, null, 2) + '\n', { flag: 'wx' });
const tasks = [];
for (const fixture of orderedCases) {
  const padding = Array.from({ length: fixture.rows }, (_, i) =>
    `Unrelated record R${i}: ${(i * 41) % 10007} verified, no action required.\n`).join('');
  const prefix = 'Use the most recent authoritative update for the requested case. Ignore unrelated records. ' +
    'Return the current amount, owner and status as JSON.\n' + padding;
  const sessions = {};
  try {
    for (const mode of modes) {
      const dir = join(output, fixture.id, mode);
      await mkdir(dir, { recursive: true });
      sessions[mode] = await openCoordinatorSession(dir, { durable: true, model: 'gpt-6.2-sol', effort: 'high' });
    }
    for (let round = 0; round < updates.length; round++) {
      if (round === 2) {
        for (const mode of modes) {
          await sessions[mode].close();
          sessions[mode] = await openCoordinatorSession(join(output, fixture.id, mode), {
            durable: true, model: 'gpt-6.2-sol', effort: 'high',
          });
        }
      }
      const ordered = orderedModes(round);
      for (const [order, mode] of ordered.entries()) {
        const current = updates[round];
        const prior = round ? `r${round}` : undefined;
        const currentRecord = updateText(current, round);
        const allRecords = updates.slice(0, round + 1).map(updateText).join('');
        const suffix = mode === 'snapshot' || round === 0
          ? allRecords + 'Return the latest authoritative update.'
          : 'Return the latest authoritative update.';
        const request = {
          id: `r${round + 1}`, scope: fixture.id, prefix, suffix, schema,
          ...(prior ? { prior_key: prior } : {}),
          ...(mode === 'append' && round ? { evidence_append: currentRecord } : {}),
        };
        const sentAt = new Date().toISOString();
        const start = performance.now();
        let result;
        try {
          result = await sessions[mode].submit(request);
        } catch (error) {
          result = { status: 'error', error: error.message };
        }
        let answer = null;
        try { answer = JSON.parse(result.message); } catch {}
        const pass = result.status === 'completed' && answer !== null &&
          typeof answer === 'object' && !Array.isArray(answer) &&
          Object.keys(answer).length === Object.keys(current).length &&
          Object.keys(current).every(key => answer[key] === current[key]);
        const traceText = result.audit_trace
          ? await readFile(join(output, fixture.id, mode, result.audit_trace), 'utf8').catch(() => '')
          : '';
        const trace = traceText.split(/\r?\n/u).filter(Boolean).map(JSON.parse);
        const requestTrace = trace.find(event => event.method === 'continuation/request')?.params;
        const record = { case: fixture.id, mode, round: round + 1, order: order + 1,
          sentAt, observedAt: new Date().toISOString(), status: result.status, pass,
          expected: current, answer, threadId: result.threadId, usage: result.usage ?? null,
          elapsedMs: Math.round(performance.now() - start), error: result.error ?? null,
          wireBytes: requestTrace?.userBytes ?? null, appendedHash: requestTrace?.appendedEvidenceSha256 ?? null,
          resumed: trace.some(event => event.method === 'continuation/resumedCheckpoint') };
        tasks.push(record);
        await appendFile(join(output, 'trials.jsonl'), JSON.stringify(record) + '\n');
        console.log(JSON.stringify(record));
      }
    }
  } finally {
    await Promise.allSettled(Object.values(sessions).map(session => session.close()));
  }
}
await writeFile(join(output, 'summary.json'), JSON.stringify(tasks, null, 2) + '\n');
assert.equal(hash(await readFile(coordinator)), sourceHash, 'Coordinator changed during benchmark');
await writeFile(join(output, 'source.json'), JSON.stringify({ coordinatorSha256: sourceHash }, null, 2) + '\n');
assert.equal(tasks.length, 12);
