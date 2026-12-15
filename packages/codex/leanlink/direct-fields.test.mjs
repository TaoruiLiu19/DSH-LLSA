import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeDirectKeys, planDirectFields} from './direct-fields.mjs';
import {structuredCandidate} from './structured.mjs';

const pair = ['L','R'];
const candidate = text => ({step:'L', text});
const right = {step:'R',text:'[1,2,3]'};
const plan = text => planDirectFields(pair,[candidate(text),right]);
const bad = {code:'INVALID_STRUCTURE'};

test('direct keys require explicit distinct step identifiers in host order', () => {
  const names = ['R','L'];
  const ids = normalizeDirectKeys(names,pair);
  assert.deepEqual(ids,pair);
  assert(Object.isFrozen(ids));
  assert.deepEqual(names,['R','L']);
  assert.equal(normalizeDirectKeys(undefined,pair),undefined);
  for (const keys of [null,false,'L',[],['L','L'],['unknown'],[''],[null],Array(1)])
    assert.throws(() => normalizeDirectKeys(keys,pair),{code:'INVALID_ARGUMENT'});
  for (const key of ['constructor','prototype','__proto__','toString','L;drop','L\n'])
    assert.throws(() => normalizeDirectKeys([key],[key]),{code:'INVALID_ARGUMENT'});
  const off = planDirectFields(undefined,[candidate('{}'),right]);
  assert.deepEqual(off.keys,[]);
  assert.equal(off.assemble('unchanged'), 'unchanged');
});

test('assembly uses only snapshotted business payloads in the selected fields', () => {
  const left = structuredCandidate('L',JSON.stringify({
    answer:'L={"amount":-2.5,"labels":["a  b","c"],"check":"data"}',check:'5 / -2',exceptions:[],
  }));
  const raw = {step:'R',text:' \n [true, false, null, "quoted: \\"x\\""]\t'};
  const selected = ['R','L'];
  const fields = planDirectFields(selected,[left,raw]);
  assert.deepEqual(fields.keys,pair);
  assert(Object.isFrozen(fields.keys));
  const expected = '{"L":{"amount":-2.5,"labels":["a  b","c"],"check":"data"},"R":[true, false, null, "quoted: \\"x\\""]';
  left.text.labels[0]='replacement';
  raw.text='[]';
  selected.pop();
  assert.equal(fields.assemble(' { } '),expected+'}');
  assert.equal(fields.assemble('{"audit": "time: \\u0030"}'),expected+',"audit": "time: \\u0030"}');
  assert.deepEqual(JSON.parse(planDirectFields(['L'],[candidate('[3]'),{step:'R',text:'plain'}])
    .assemble('{"R":"normal"}')),{L:[3],R:'normal'});
});

test('ineligible or ambiguous branches fall back to full review as a unit', () => {
  const values = [undefined,null,false,0,1n,new Date(),[NaN],[Infinity],[-0],[9007199254740992],
    [undefined], Array(1), {n:Symbol()}, {toJSON(){return 0;}}, {nested:{constructor:42}},
    '{"n":1,"n":2}', '{"k":{"x":1,"\\u0078":1}}', '{"value":9007199254740993}',
    '{"n":1e400}', '[0.10]', '[1.0000000000000001]', '[-0]', '["\\ud800"]',
    '{"__proto__":{"a":1}}', ' [1] prose', 'L=[1]', ' [1][2] ', 'null', '42', '""', '[bad]'];
  const cyclic = {}; cyclic.a=cyclic;
  values.push(cyclic);
  let touched=false;
  values.push({get value(){touched=true;return 1;}});
  for (const item of values) {
    const p = plan(item);
    assert.deepEqual(p.keys,[]);
    assert.equal(p.assemble('untouched'),'untouched');
  }
  assert.equal(touched,false);
  for (const rows of [[right], [candidate({}),right,right],
    [{...candidate('{}'),exceptions:['caveat']},right],[{...candidate('{}'),exceptions:'not an array'},right]])
    assert.deepEqual(planDirectFields(pair,rows).keys,[]);
});

test('final assembly rejects collisions, hidden duplicate keys, unsafe or lossy JSON and nonobjects', () => {
  const fields = plan('[1]');
  for (const final of [null,0,{},'','null','[1]', '{} more','{}{}','{"L":false}','{"\\u0052":[1]}',
    '{"a":true,"a":false}', '{"a":[{"b":2,"\\u0062":3}]}','{"__proto__":2}',
    '{"ok":{"prototype":1}}','{"n":1e-600}','{"n":9007199254740993}', '{"string":"\\ud800"}'])
    assert.throws(() => fields.assemble(final),bad);
  assert.equal(fields.assemble('{"audit":{"L":1}}'),'{"L":[1],"R":[1,2,3],"audit":{"L":1}}');
});
