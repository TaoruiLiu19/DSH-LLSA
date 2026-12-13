import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { out: { type: 'string' } },
});
if (!positionals.length) {
  throw new Error('Usage: node summarize.mjs [--out result.json] <run-dir> [run-dir ...]');
}
const prices = { input: 2, cachedInput: 0.1, output: 10, currency: 'USD', unit: 'per million tokens' };
const phases = ['connect', 'read_checkpoint', 'model_turn'];
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const readLines = async path => (await readFile(path, 'utf8')).split(/\r?\n/u).filter(Boolean).map(JSON.parse);
const maybeRead = async (fn, path) => {
  try { return await fn(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
const integer = n => Number.isSafeInteger(n) && n >= 0;
const runs = [];
let sourceSignature;
const fixturesBySize = new Map();
const expectedByTurn = new Map();
const scriptDir = dirname(fileURLToPath(import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const currentRunner = sha(await readFile(join(scriptDir, 'run.mjs')));
const currentCoordinator = sha(await readFile(join(scriptDir, '../../../packages/codex/continuation/coordinator-session.mjs')));

for (const argument of positionals) {
  const folder = resolve(argument);
  const plan = await readJson(join(folder, 'plan.json'));
  const source = await maybeRead(readJson, join(folder, 'source.json'));
  const rows = await maybeRead(readLines, join(folder, 'trials.jsonl')) ?? [];
  assert.ok(plan.coordinatorSha256 && plan.runnerSha256 && Array.isArray(plan.scheduling) &&
    Array.isArray(plan.updates), `Invalid plan in ${folder}`);
  const signature = JSON.stringify([plan.coordinatorSha256, plan.runnerSha256, plan.model, plan.effort]);
  sourceSignature ??= signature;
  assert.equal(signature, sourceSignature, 'Runs have different runner, coordinator, or model fingerprints');
  if (source) assert.equal(source.coordinatorSha256, plan.coordinatorSha256, 'Coordinator changed during run');
  const fixtures = JSON.stringify({
    cases: plan.scheduling.map(({ case: name, initialRows, rounds }) =>
      ({ case: name, initialRows, rounds: rounds.map(item => item.round) })).sort((a, b) => a.case.localeCompare(b.case)),
    updates: plan.updates,
  });
  if (fixturesBySize.has(plan.revisionRows)) assert.equal(fixtures, fixturesBySize.get(plan.revisionRows), 'Task fingerprint differs');
  else fixturesBySize.set(plan.revisionRows, fixtures);
  const lookup = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.case, row.mode, row.round]);
    assert.ok(!lookup.has(key), `Duplicate trial in ${folder}`);
    lookup.set(key, row);
  }
  const scheduled = plan.scheduling.flatMap(task => task.rounds.flatMap(round =>
    round.order.map((mode, index) => ({ case: task.case, mode, round: round.round, order: index + 1 }))));
  assert.equal(new Set(scheduled.map(x => JSON.stringify([x.case, x.mode, x.round]))).size, scheduled.length);
  const scheduledKeys = new Set(scheduled.map(x => JSON.stringify([x.case, x.mode, x.round])));
  for (const key of lookup.keys()) assert.ok(scheduledKeys.has(key), 'Unexpected trial');
  const turns = [];
  for (const item of scheduled) {
    const row = lookup.get(JSON.stringify([item.case, item.mode, item.round]));
    if (!row) {
      turns.push({ ...item, status: 'missing', pass: false, usage: null, elapsedMs: null, timings: null,
        traceAvailable: false, taskHashVerified: false });
      continue;
    }
    assert.equal(row.order, item.order, 'Recorded execution order differs from plan');
    const expectedKey = JSON.stringify([item.case, item.round]);
    const expected = JSON.stringify(row.expected);
    assert.ok(expected !== undefined, 'Expected answer missing from trial');
    if (expectedByTurn.has(expectedKey)) assert.equal(expected, expectedByTurn.get(expectedKey), 'Expected answers differ across arms or runs');
    else expectedByTurn.set(expectedKey, expected);
    const answer = row.answer;
    const pass = row.status === 'completed' && answer !== null && typeof answer === 'object' &&
      !Array.isArray(answer) && Object.keys(answer).length === Object.keys(row.expected).length &&
      Object.keys(row.expected).every(key => answer[key] === row.expected[key]);
    assert.equal(row.pass, pass, 'Recorded grading disagrees with independent scoring');
    const events = await maybeRead(readLines, join(folder, item.case, item.mode, `r${item.round}.jsonl`));
    const request = events?.find(event => event.method === 'continuation/request')?.params;
    const result = events?.findLast(event => event.method === 'continuation/result')?.params;
    const timings = events ? Object.fromEntries(phases.map(phase => {
      const matches = events.filter(event => event.method === 'continuation/stageTiming' && event.params?.stage === phase);
      return [phase, matches.length ? { elapsedMs: matches.reduce((n, event) => n + event.params.elapsedMs, 0),
        succeeded: matches.every(event => event.params.succeeded) } : null];
    })) : null;
    if (result?.usage && row.usage) assert.deepEqual(result.usage, row.usage, 'Trace and trial usage differ');
    if (request) {
      assert.equal(request.model, plan.model);
      assert.equal(request.effort, plan.effort);
      assert.equal(request.userBytes, row.wireBytes);
      if (item.mode === 'append' && item.round > 1 && row.status === 'completed') {
        assert.equal(request.appendedEvidenceSha256, plan.updates.find(x => x.round === item.round)?.sha256);
      }
    }
    const u = row.usage;
    const validUsage = u && integer(u.input_tokens) && integer(u.cached_input_tokens) &&
      u.cached_input_tokens <= u.input_tokens && integer(u.output_tokens);
    const writeKnown = validUsage && u.cache_write_input_tokens === 0;
    turns.push({ ...item, status: row.status, pass, usage: validUsage ? u : null,
      usageComplete: !!validUsage && writeKnown, elapsedMs: integer(row.elapsedMs) ? row.elapsedMs : null,
      wireBytes: row.wireBytes ?? null, resumed: !!row.resumed, timings,
      traceAvailable: !!events, taskHashVerified: !!request,
      evidenceSha256: request?.evidenceSha256 ?? null, userSha256: request?.userSha256 ?? null,
      threadId: row.threadId ?? null });
  }
  const pairs = [];
  for (const task of plan.scheduling) {
    const selected = mode => turns.filter(row => row.case === task.case && row.mode === mode);
    const full = selected('snapshot');
    const append = selected('append');
    const complete = group => group.length === task.rounds.length &&
      group.every(row => row.status === 'completed' && row.pass && row.usageComplete && row.traceAvailable);
    const sameThread = group => group.every(row => row.threadId && row.threadId === group[0].threadId);
    const hashParity = full.every((row, i) => row.evidenceSha256 &&
      row.evidenceSha256 === append[i]?.evidenceSha256) && full[0]?.userSha256 === append[0]?.userSha256;
    const comparable = complete(full) && complete(append) && sameThread(full) && sameThread(append) &&
      hashParity && !!source;
    function aggregate(group) {
      const metered = group.filter(row => row.usageComplete);
      const sum = (items, f) => items.reduce((total, item) => total + f(item), 0);
      const token = name => sum(metered, row => row.usage[name]);
      const input = token('input_tokens'), cached = token('cached_input_tokens'), output = token('output_tokens');
      const observedKnown = ((input - cached) * prices.input + cached * prices.cachedInput + output * prices.output) / 1e6;
      const coldKnown = (input * prices.input + output * prices.output) / 1e6;
      const allMetered = metered.length === group.length;
      const phaseTotals = Object.fromEntries(phases.map(name => {
        const measured = group.filter(row => row.timings?.[name]);
        return [name, { count: measured.length, elapsedMsKnown: sum(measured, row => row.timings[name].elapsedMs),
          failed: measured.filter(row => !row.timings[name].succeeded).length }];
      }));
      return { rounds: group.length, completed: group.filter(row => row.status === 'completed').length,
        passed: group.filter(row => row.pass).length, metered: metered.length, input, cached, output,
        observed: allMetered ? observedKnown : null, cold: allMetered ? coldKnown : null,
        observedKnown, coldKnown, elapsedMsKnown: sum(group, row => row.elapsedMs ?? 0),
        elapsedCount: group.filter(row => row.elapsedMs !== null).length,
        followupBytesKnown: sum(group.filter(row => row.round > 1), row => row.wireBytes ?? 0), phases: phaseTotals };
    }
    const snapshot = aggregate(full), candidate = aggregate(append);
    const delta = name => comparable && snapshot[name] > 0 ? (candidate[name] / snapshot[name] - 1) * 100 : null;
    pairs.push({ case: task.case, comparable, sameThread: sameThread(full) && sameThread(append), hashParity,
      snapshot, append: candidate, observedDeltaPct: delta('observed'), coldDeltaPct: delta('cold'),
      elapsedDeltaPct: delta('elapsedMsKnown') });
  }
  runs.push({ run: basename(folder), rotation: plan.rotation, revisionRows: plan.revisionRows,
    currentRunnerMatches: currentRunner === plan.runnerSha256,
    currentCoordinatorMatches: currentCoordinator === plan.coordinatorSha256,
    finalizedSourceFingerprint: !!source, scheduled: scheduled.length, recorded: rows.length, pairs,
    turns: turns.map(({ threadId, ...row }) => row) });
}
const result = { methodology: 'All planned rounds included; incomplete or unequal delivery is excluded from paired percentages.',
  priceNote: 'Reference usage-based estimates, not a subscription invoice. Cache-write quantity must be known zero.',
  prices, source: JSON.parse(sourceSignature), runs };
const output = JSON.stringify(result, null, 2) + '\n';
if (values.out) await writeFile(resolve(values.out), output, { flag: 'wx' });
else process.stdout.write(output);
