import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { positionals: [source, destination], values } = parseArgs({
  allowPositionals: true,
  options: {
    'dry-run': { type: 'boolean' },
    case: { type: 'string', multiple: true },
    rotation: { type: 'string', default: '0' },
  },
});
const rotation = Number(values.rotation);
if (!source || (!values['dry-run'] && !destination) || ![0, 1, 2].includes(rotation)) {
  throw new Error('Usage: node run.mjs <repository> <new-output-dir> [--case ID] [--rotation 0|1|2] [--dry-run]');
}
const repo = resolve(source);
const coordinator = join(repo, 'packages/codex/continuation/coordinator-session.mjs');
const historicalPlan = resolve(import.meta.dirname, 'reference-plan.json');
const hash = value => createHash('sha256').update(value).digest('hex');
const json = value => JSON.stringify(value);
const model = 'gpt-6.2-sol';
const effort = 'high';
const schema = {
  type: 'object', additionalProperties: false,
  properties: {
    amount: { type: 'integer' }, owner: { type: 'string' },
    status: { type: 'string', enum: ['hold', 'ready'] },
    citations: { type: 'array', items: { type: 'string' } },
  },
  required: ['amount', 'owner', 'status', 'citations'],
};
const rates = { input: 2, cachedInput: 0.10, output: 10 };
const arms = ['fresh', 'full', 'suffix'];

function workOrder({ id, length, title, chapters, rounds, seed }) {
  const prefix = 'Prepare a current internal approval record for ' + title + '. This work order uses section IDs as citations.';
  const target = 'W' + (6000 + seed * 17);
  const rows = Array.from({ length: chapters }, (_, chapter) => {
    const records = Array.from({ length: length === 'long' ? 57 : 4 }, (_, index) => {
      const number = chapter * 100 + index;
      return 'W' + (9000 + seed * 163 + number) + '|'
        + (11 + (number * 19 + seed * 31) % 851) + '|TEAM-'
        + (10 + (number * 7 + seed) % 82) + '|' + ['canceled', 'approved', 'pending'][number % 3]
        + '|completed reconciliation reference ' + (seed * 71 + number * 37) + ' category ' + (number % 19);
    });
    return ['ledger-' + (chapter + 1), records];
  });
  const sourceIndex = Math.floor(chapters * 0.73);
  const sourceId = rows[sourceIndex][0];
  const units = 21 + seed * 4;
  let owner = 'TEAM-' + (12 + seed);
  let rate = 19 + seed * 3;
  let hasHold = true;
  const sources = Object.fromEntries(rows.map(([key, records]) => [key, records.join('\n')]));
  const history = [];
  for (let turn = 0; turn < rounds; turn++) {
    if (turn === 1) { rate += 9; hasHold = false; }
    if (turn === 3) { owner = 'TEAM-' + (81 + seed); rate -= 4; }
    if (turn === 4) { hasHold = true; }
    if (turn === 5) { hasHold = false; rate += 3; }
    const values = [...rows[sourceIndex][1]];
    values.splice(Math.floor(values.length * .85), 0, target + '|' + units + '|' + owner + '|approved|target');
    const evidence = {
      ...sources,
      [sourceId]: values.join('\n'),
      policy: 'Ledger fields are code|units|owner|entry-status|note. For the target code, amount is current units times its current unit rate. Return hold if an active authorization block exists for the target, otherwise ready. Cite the matching ledger section, the current rate and this policy, plus the active block if applicable. Ignore other codes.',
      rate: 'Current ' + target + ' unit rate = ' + rate + '.',
    };
    if (hasHold) evidence.authorization = 'Active block for ' + target + ' until audit is reconciled.';
    const expected = { amount: units * rate, owner, status: hasHold ? 'hold' : 'ready',
      citations: [sourceId, 'policy', 'rate', ...(hasHold ? ['authorization'] : [])].sort() };
    history.push({ evidence, suffix: 'Revision ' + (turn + 1) + '. Return the approval record for ' + target + ' with amount, owner, status and exact section citations.', expected });
  }
  return { id, length, title, prefix, history };
}


const inputs = [
  ['release-check', 'short', 'a software release approval', 4, 3, 7],
  ['shift-update', 'short', 'an operations coverage approval', 4, 3, 11],
  ['claims-audit', 'long', 'a supplier claims reconciliation', 10, 6, 17],
  ['inventory-audit', 'long', 'a warehouse adjustment approval', 12, 6, 23],
].map(([id, length, title, chapters, rounds, seed]) => workOrder({ id, length, title, chapters, rounds, seed }));

function evidenceEdits(before, after) {
  const edits = [];
  for (const section of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[section] === after[section]) continue;
    if (!Object.hasOwn(after, section)) {
      edits.push(['remove', section]);
      continue;
    }
    const oldLines = before[section]?.split('\n') ?? [];
    const newLines = after[section].split('\n');
    const changed = oldLines.flatMap((line, index) => line === newLines[index] ? [] : [index]);
    if (oldLines.length > 1 && oldLines.length === newLines.length && changed.length === 1) {
      const index = changed[0];
      edits.push(['replace_line', section, index + 1, oldLines[index], newLines[index]]);
    } else {
      edits.push(['set', section, after[section]]);
    }
  }
  return edits;
}

function authorizedArchive(item) {
  const initial = item.history[0].evidence;
  const revisions = item.history.slice(1).map(({ evidence }, index) => ({
    revision: index + 2, edits: evidenceEdits(item.history[index].evidence, evidence),
  }));
  const reconstructed = { ...initial };
  for (const { revision, edits } of revisions) {
    for (const [action, section, value, before, after] of edits) {
      if (action === 'remove') {
        assert(Object.hasOwn(reconstructed, section));
        delete reconstructed[section];
      } else if (action === 'replace_line') {
        const lines = reconstructed[section].split('\n');
        assert.equal(lines[value - 1], before);
        lines[value - 1] = after;
        reconstructed[section] = lines.join('\n');
      } else {
        assert.equal(action, 'set');
        reconstructed[section] = value;
      }
    }
    assert.deepEqual(reconstructed, item.history[revision - 1].evidence, item.id + ' revision ' + revision);
  }
  return item.prefix + '\n\nAuthorized work-order archive (JSON below). The initial object is Revision 1. '
    + 'For the numbered revision in the question, apply the revision entries up to and including that number, in order. '
    + 'Ignore later entries. An empty edit list keeps the prior evidence. Edits are [set, section, new text], [remove, section], '
    + 'or [replace_line, section, one-based line number, old text, new text]. If the question also includes a full current '
    + 'snapshot, use it directly for that revision. Return only the schema fields with exact evidence section IDs.\n'
    + json({ initial, revisions }) + '\n\n';
}

function grade(message, expected) {
  let answer;
  try { answer = JSON.parse(message); } catch { return { score: 0 }; }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return { score: 0 };
  const { amount, owner, status, citations } = answer;
  const score = Number(amount === expected.amount) + Number(owner === expected.owner) + Number(status === expected.status)
    + Number(Array.isArray(citations) && json([...citations].sort()) === json(expected.citations));
  return { score, answer };
}

function requestFor(fixture, arm, round, predecessor) {
  const request = fixture.item.history[round];
  const suffix = arm === 'suffix' || round === 0 ? request.suffix
    : 'Current full evidence snapshot for this revision (JSON). Use this snapshot as the current evidence.\n'
      + json(request.evidence) + '\n\n' + request.suffix;
  assert(Buffer.byteLength(fixture.prefix) + Buffer.byteLength(suffix) <= 300_000);
  return {
    id: 'round-' + (round + 1), scope: fixture.item.id, prefix: fixture.prefix, suffix, schema,
    ...(predecessor ? { prior_key: predecessor } : {}),
  };
}

function orderFor(caseIndex, round) {
  const first = (caseIndex + round + rotation) % arms.length;
  return [...arms.slice(first), ...arms.slice(0, first)];
}

const historical = JSON.parse(await readFile(historicalPlan, 'utf8'));
assert.deepEqual(inputs.map(item => ({ id: item.id, length: item.length, rounds: item.history.length, fingerprint: hash(json(item)) })), historical.cases);
assert.equal(inputs.reduce((total, item) => total + item.history.length * arms.length, 0), 54);
const filters = new Set(values.case ?? []);
assert([...filters].every(id => inputs.some(item => item.id === id)), 'Unknown --case');
const fixtures = inputs.map((item, caseIndex) => ({ item, caseIndex, prefix: authorizedArchive(item) }))
  .filter(({ item }) => !filters.size || filters.has(item.id));
const cases = fixtures.map(fixture => ({
  id: fixture.item.id, length: fixture.item.length, rounds: fixture.item.history.length,
  originalFixtureSha256: hash(json(fixture.item)), immutablePrefixSha256: hash(fixture.prefix),
  immutablePrefixBytes: Buffer.byteLength(fixture.prefix),
  wirePlan: fixture.item.history.map((_, round) => orderFor(fixture.caseIndex, round).map(arm => {
    const previous = round && arm !== 'fresh' ? 'round-' + round : undefined;
    const { prefix, suffix } = requestFor(fixture, arm, round, previous);
    return { arm, mode: previous ? 'followup' : 'inline', userBytes: Buffer.byteLength(previous ? suffix : prefix + suffix) };
  })),
}));
for (const fixture of fixtures) {
  assert.equal(new Set(arms.map(arm => requestFor(fixture, arm, 0).suffix)).size, 1);
  assert(fixture.item.history.every(({ expected }) => grade(json(expected), expected).score === 4));
}
const plan = {
  model, effort, repeats: 1, rotation, pricesUsdPerMillion: rates,
  estimatedCacheWritePolicy: 'not separately priced in this scenario; observed nonzero or absent cache-write quantities are reported',
  coordinatorSha256: hash(await readFile(coordinator)), originalPlanSha256: hash(await readFile(historicalPlan)),
  measurement: 'Codex coordinator only; no worker inference; time per submitted round plus total benchmark wall time',
  baselineCaution: 'This is a new experiment on frozen, pre-authorized revisions. Evidence transport changed from the historical holdout, which did not preauthorize later revisions.',
  accounting: 'Only provider-reported input/cached/output are priced. Blocked or unmetered planned rounds are marked missing; known attempts are counted, including failures.',
  arms: {
    fresh: 'New thread per round; common authorized archive plus full current snapshot after round 1.',
    full: 'Original exact thread; common authorized archive at round 1 plus full current snapshot on each follow-up.',
    suffix: 'Original exact thread; common authorized archive at round 1 plus only the revision question on each follow-up.',
  },
  cases,
};
if (values['dry-run']) {
  if (destination) {
    await mkdir(dirname(resolve(destination)), { recursive: true });
    await writeFile(resolve(destination), json(plan) + '\n', { encoding: 'utf8', flag: 'wx' });
  }
  console.log(json({ fixtureFingerprintsMatch: true, scheduledRounds: cases.reduce((n, item) => n + item.rounds * arms.length, 0), coordinatorSha256: plan.coordinatorSha256, cases: cases.map(({ wirePlan, ...item }) => ({ ...item, wirePlan })) }));
} else {
  await run(plan);
}

async function run(plan) {
  const output = resolve(destination);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
  await writeFile(join(output, 'plan.json'), JSON.stringify({ ...plan, startedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
  const { openCoordinatorSession } = await import(pathToFileURL(coordinator));
  const started = performance.now();
  const rows = [];
  for (const fixture of fixtures) await runCase(output, openCoordinatorSession, fixture, rows);
  await writeFile(join(output, 'summary.json'), JSON.stringify({
    wallElapsedMs: Math.round(performance.now() - started),
    cases: fixtures.flatMap(({ item }) => arms.map(arm => summarize(item, arm, rows))),
  }, null, 2) + '\n', 'utf8');
}

async function runCase(output, openCoordinatorSession, fixture, rows) {
  const { item, caseIndex, prefix } = fixture;
  const caseDir = join(output, item.id);
  await mkdir(caseDir);
  await writeFile(join(caseDir, 'fixture.json'), JSON.stringify({ item, prefix }, null, 2) + '\n', 'utf8');
  const dirs = Object.fromEntries(arms.map(arm => [arm, join(caseDir, arm)]));
  const sessions = {};
  const previous = {};
  const firstThread = {};
  async function restart(arm) {
    if (sessions[arm]) await sessions[arm].close();
    sessions[arm] = await openCoordinatorSession(dirs[arm], { durable: true, model, effort });
  }
  try {
    for (const arm of arms) await restart(arm);
    for (const [round, revision] of item.history.entries()) {
      const restarted = round === Math.floor(item.history.length / 2);
      if (restarted) for (const arm of arms) await restart(arm);
      for (const [orderIndex, arm] of orderFor(caseIndex, round).entries()) {
        const core = { case: item.id, length: item.length, arm, round: round + 1, order: orderIndex + 1,
          possible: 4, expected: revision.expected, brokerRestarted: restarted };
        let row;
        if (round && arm !== 'fresh' && !previous[arm]) {
          row = { ...core, status: 'blocked_predecessor', score: 0, turnStarted: false, usage: null };
        } else {
          const input = requestFor(fixture, arm, round, previous[arm]);
          const sentAt = new Date().toISOString();
          const turnStarted = performance.now();
          let result;
          try {
            result = await sessions[arm].submit(input);
          } catch (error) {
            result = { status: 'error', error: error.message };
          }
          const audit = await readAudit(dirs[arm], result.audit_trace ?? input.id + '.jsonl');
          const { message, ...receipt } = result;
          const quality = result.status === 'completed' ? grade(message, revision.expected) : { score: 0 };
          firstThread[arm] ??= result.threadId;
          const sameThread = Boolean(result.threadId && result.threadId === firstThread[arm]);
          if (arm !== 'fresh') previous[arm] = quality.score === 4 && sameThread ? input.id : null;
          row = {
            ...core, status: result.status, ...quality, sentAt, observedAt: new Date().toISOString(),
            threadId: result.threadId, turnId: result.turnId, sameThread,
            turnStarted: result.turn_started ?? audit.turnStarted, usage: result.usage ?? null,
            wire: audit.wire, checkpoint: audit.checkpoint, elapsedMs: result.elapsed_ms ?? Math.round(performance.now() - turnStarted),
            receipt,
          };
          await appendFile(join(dirs[arm], 'responses.jsonl'), json({ id: input.id, message: message ?? null, receipt }) + '\n', 'utf8');
        }
        rows.push(row);
        await appendFile(join(output, 'trials.jsonl'), json(row) + '\n', 'utf8');
        console.log(item.id, arm, row.round, row.status, row.score + '/4', row.usage?.input_tokens ?? 'missing usage');
      }
    }
  } finally {
    await Promise.allSettled(Object.values(sessions).map(session => session.close()));
  }
}

async function readAudit(dir, filename) {
  try {
    const contents = await readFile(join(dir, filename), 'utf8');
    const trace = contents.split('\n').filter(Boolean).map(JSON.parse);
    return {
      wire: trace.find(event => event.method === 'continuation/request')?.params,
      checkpoint: trace.find(event => ['continuation/verifiedCheckpoint', 'continuation/resumedCheckpoint'].includes(event.method)),
      turnStarted: trace.some(event => event.method === 'turn/start'),
    };
  } catch (error) {
    if (error.code === 'ENOENT') return { turnStarted: null };
    throw error;
  }
}

function summarize(item, arm, rows) {
  const scheduled = rows.filter(row => row.case === item.id && row.arm === arm);
  const integer = value => Number.isSafeInteger(value) && value >= 0;
  const metered = scheduled.filter(({ usage }) => usage && integer(usage.input_tokens) && integer(usage.cached_input_tokens)
    && usage.cached_input_tokens <= usage.input_tokens && integer(usage.output_tokens));
  const count = field => metered.reduce((value, { usage }) => value + usage[field], 0);
  const input = count('input_tokens');
  const cached = count('cached_input_tokens');
  const output = count('output_tokens');
  const amountObserved = ((input - cached) * rates.input + cached * rates.cachedInput + output * rates.output) / 1e6;
  const amountAllMiss = (input * rates.input + output * rates.output) / 1e6;
  const completeUsage = metered.length === item.history.length;
  const followups = scheduled.filter(row => row.round > 1);
  return {
    case: item.id, length: item.length, arm, rounds: item.history.length,
    completed: scheduled.filter(row => row.status === 'completed').length,
    score: scheduled.reduce((value, row) => value + row.score, 0), possible: item.history.length * 4,
    strict: scheduled.length === item.history.length && scheduled.every(row => row.status === 'completed' && row.score === 4),
    sameThreadFollowups: followups.filter(row => row.sameThread).length,
    checkpointProofs: followups.filter(row => row.checkpoint).length,
    followupUserBytesKnown: followups.reduce((value, row) => value + (row.wire?.userBytes ?? 0), 0),
    followupWireRecords: followups.filter(row => row.wire).length,
    metered: metered.length, missingUsage: item.history.length - metered.length,
    input, cached, output,
    reasoning: metered.every(({ usage }) => integer(usage.reasoning_output_tokens)) ? count('reasoning_output_tokens') : null,
    cacheWriteKnown: metered.filter(({ usage }) => integer(usage.cache_write_input_tokens)).length,
    cacheWriteTokensKnown: metered.reduce((value, { usage }) => value + (integer(usage.cache_write_input_tokens) ? usage.cache_write_input_tokens : 0), 0),
    estimatedObservedUsd: completeUsage ? amountObserved : null, estimatedAllMissUsd: completeUsage ? amountAllMiss : null,
    estimatedObservedKnownUsd: metered.length ? amountObserved : null, estimatedAllMissKnownUsd: metered.length ? amountAllMiss : null,
    elapsedMsKnown: scheduled.reduce((value, row) => value + (row.elapsedMs ?? 0), 0),
  };
}
