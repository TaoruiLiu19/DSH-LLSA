// Recalculate the public extract. No frameworks, model calls or installation required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const data = JSON.parse(readFileSync(new URL('./receipts.json', import.meta.url), 'utf8'));
const { fixture, series } = data;
const installed = '0.4.3-integrated.17';
const sum = values => values.reduce((s, n) => s + n, 0);
const tokens = row => sum(Object.values(row.usage).map(sum));
const saving = (a, b) => (100 * (a - b) / a).toFixed(1) + '%';
const sides = ['L', 'R'];

function minutes(s) {
  assert.match(s, /^(?:[01]\d|2[0-3]):[0-5]\d$/);
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}

// Every fixture has independent inputs for A–F, with one side changed in the revision.
function solve(f, phase) {
  const times = f.L[0].includes(':');
  const metric = phase === 'summary' || phase === 'reopen';
  const [left, right] = sides.map(key => {
    const lines = key === f.change && phase !== 'first' ? f.edit : f[key];
    const rows = lines.map(s => s.split(' '));
    return Array.from('ABCDEF', id => {
      const group = rows.filter(([k]) => k === id);
      assert.ok(group.length);
      if (times) {
        assert.equal(group.length, 1);
        const [, a, b, flag] = group[0];
        if (key === 'L') return (minutes(b) - minutes(a) + 1440) % 1440;
        return Number(a) + (flag === 'Y' ? Number(b) : 0);
      }
      const eligible = key === 'L' ? 'POST' : 'Y';
      return sum(group.map(([, n, status]) => status === eligible ? Number(n) : 0));
    });
  });
  const rules = {
    'max(left-right,0)': d => Math.max(0, d),
    'left > right': d => Number(d > 0),
    'left-right': d => d,
    'max(right-left,0)': d => Math.max(0, -d),
  };
  const apply = rules[f.rules[Number(metric)]];
  const joint = left.map((x, i) => apply(x - right[i]));
  return { left, right, joint, total: sum(joint) };
}

const pairs = [], timeouts = [], metered = [];
let sharedDraft = 0, reopens = 0, unpaired = 0;
assert.equal(data.cachedInputPerMeteredCall, 0);
for (const { sdk, plugin, fixture: id, stages } of series) {
  const f = fixture[id];
  assert.notDeepEqual(f.edit, f[f.change]);
  assert.ok([installed, 'workspace-patient'].includes(plugin));
  for (const row of stages) {
    const { phase, arm, usage, answer, timeout } = row;
    const expected = solve(f, phase);
    assert.ok(row.ms > 0);
    for (const [step, counts] of Object.entries(usage)) {
      if (counts === null) {
        assert.equal(step, timeout);
        timeouts.push(sdk + '/' + step);
      } else {
        assert.ok(counts.length === 2 && counts.every(n => Number.isSafeInteger(n) && n > 0));
        metered.push(sum(counts));
      }
    }
    if (timeout) {
      assert.equal(stages.length, 1);
      assert.equal(phase, 'first');
      assert.equal(answer, undefined);
      assert.equal(usage[timeout], null);
      for (const key of sides.filter(k => k !== timeout)) {
        assert.deepEqual(row.partial[key], key === 'L' ? expected.left : expected.right);
      }
      continue;
    }
    assert.deepEqual(answer, expected);
    if (phase === 'reopen') {
      assert.deepEqual(usage, {});
      assert.equal(arm, 'managed');
      reopens++;
      continue;
    }
    if (phase === 'first' && plugin === installed) sharedDraft += tokens(row);
    const reuse = [];
    if (arm === 'managed' && phase === 'edit') reuse.push(...sides.filter(k => k !== f.change));
    if (arm === 'managed' && phase === 'summary') reuse.push(...sides);
    assert.deepEqual(row.reuse ?? [], reuse);
    assert.deepEqual(Object.keys(usage).sort(), [...sides, 'main'].filter(k => !reuse.includes(k)));
    if (arm === 'native') assert.ok(row.overlapMs > 0 && row.overlapMs < row.ms);
  }
  for (const phase of ['edit', 'summary']) {
    const revisions = stages.filter(r => r.phase === phase);
    if (!revisions.length) continue; // A failed draft stopped the sequence.
    const native = revisions.find(r => r.arm === 'native');
    const managed = revisions.find(r => r.arm === 'managed');
    if (!native) {
      assert.ok(plugin === 'workspace-patient' && managed);
      unpaired++;
      continue;
    }
    assert.equal(revisions.length, 2);
    assert.deepEqual(native.answer, managed.answer);
    // Hold the original aggregate fixed and remove only the readers skipped by LeanLink.
    const retained = tokens(native) - sum(managed.reuse.map(k => sum(native.usage[k])));
    pairs.push({ sdk, plugin, phase, native, managed, retained });
  }
}
assert.deepEqual(timeouts.sort(), ['autogen-agentchat/L', 'crewai/main']);
assert.deepEqual([series.length, reopens, unpaired, metered.length, sum(metered)], [6, 4, 2, 45, 41489]);
console.log('Accepted calls:', metered.length + timeouts.length, 'known tokens:', sum(metered),
  'unknown usage:', timeouts.join(', '));

function report(label, group, expected, draft = 0) {
  const a = sum(group.map(p => tokens(p.native))) + draft;
  const b = sum(group.map(p => tokens(p.managed))) + draft;
  assert.deepEqual([group.length, a, b, saving(a, b)], expected);
  console.log(label, a, '->', b, saving(a, b));
}
const base = pairs.filter(p => p.plugin === installed);
const later = pairs.filter(p => p.plugin !== installed);
report('One side', pairs.filter(p => p.phase === 'edit'), [3, 7944, 5971, '24.8%']);
report('Summary', pairs.filter(p => p.phase === 'summary'), [3, 7923, 3919, '50.5%']);
report('All paired revisions', pairs, [6, 15867, 9890, '37.7%']);
report('Installed', base, [4, 10588, 6594, '37.7%']);
report('Longer waits', later, [2, 5279, 3296, '37.6%']);
assert.equal(sharedDraft, 5273);
report('Installed + shared drafts (estimate)', base, [4, 15861, 11867, '25.2%'], sharedDraft);
const proxy = [base, later].map(group => sum(group.map(p => p.retained)));
assert.deepEqual(proxy, [6605, 3285]);
console.log('Native with unchanged readers removed (estimate):', proxy.join(' + '), '=', sum(proxy));

const continuous = pairs.filter(p => !p.native.interrupted);
const seconds = arm => (sum(continuous.map(p => p[arm].ms)) / 1000).toFixed(2);
assert.deepEqual([continuous.length, seconds('native'), seconds('managed')], [5, '309.28', '134.64']);
console.log('Uninterrupted pairs:', continuous.length, 'seconds:', seconds('native'), '->', seconds('managed'));
console.table(pairs.map(({ sdk, phase, native, managed, retained }) => ({
  sdk, phase, native: tokens(native), managed: tokens(managed), nativeCacheEstimate: retained,
  nativeMs: native.interrupted ? 'interrupted' : native.ms, managedMs: managed.ms,
})));
