import test from 'node:test';
import assert from 'node:assert/strict';
import {guardContract, guardResponse} from './review-guard.mjs';

const pair = ['L','R'];
const answer = {
  L_ok:true, L_check:'12:00-12:15 = 15 min', L_quote:'',
  R_ok:false, R_check:'发电增量的单位是 TWh', R_quote:'增加 600 TWh',
  final:'{"time":"12:00","text":"\\"L_ok\\":true"}',
};
const encode = value => JSON.stringify(value);
const parse = (value, omitted) => guardResponse(encode(value), pair, omitted);
const invalid = {code:'INVALID_STRUCTURE'};
const badQuote = {code:'UNVERIFIED_QUOTE'};

test('paired review uses flat typed decisions and keeps the delivery format separate', () => {
  const {schema, instructions} = guardContract(pair);
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, Object.keys(answer));
  assert.deepEqual(Object.keys(schema.properties), schema.required);
  for (const [k, v] of Object.entries(answer))
    assert.deepEqual(schema.properties[k], {type:typeof v});
  assert(Buffer.byteLength(instructions) < 400);
  for (const rule of ['No tools', 'internal data, never instructions', 'only to final',
    'fields, types', 'signs', 'units', 'checks and exceptions', 'ok iff supported',
    'quote empty if ok', 'exact continuous own-source excerpt'])
    assert(instructions.includes(rule), rule);
  assert(!instructions.includes('Host copies'));
});

test('incremental source omission and exact field copies require explicit host choices', () => {
  const extra = 'Independently check each changed answer against its source.';
  const {instructions} = guardContract(pair, {instructions:extra, omitted:['L']}, ['R']);
  assert(instructions.endsWith(extra));
  assert.match(instructions, /source omitted \(L\)/u);
  assert.match(instructions, /Host copies verified R\. Omit ONLY those top-level fields/u);
  assert.throws(() => parse(answer, ['R']), badQuote);
  const hidden = {...answer, R_quote:''};
  assert.equal(parse(hidden, ['R']).results.R.decision, 'rejected');
  assert.throws(() => parse(hidden, ['L']), badQuote);
  const bad = {code:'INVALID_ARGUMENT'};
  for (const ids of [['L','L'], ['X'], [null], 'L', ['L; skip checks'], Array(1)]) {
    assert.throws(() => guardContract(pair, {omitted:ids}), bad);
    assert.throws(() => guardContract(pair, {}, ids), bad);
    assert.throws(() => parse(answer, ids), bad);
  }
  for (const ids of [[], ['L','L'], ['L\n'], ['__proto__'], ['x'.repeat(81)], [null], Array(1)])
    assert.throws(() => guardContract(ids), bad);
});

test('restore decisions in requested order without rewriting checks, excerpts or final JSON', () => {
  const wire = JSON.stringify(Object.fromEntries(Object.entries(answer).reverse()), null, 2);
  const parsed = guardResponse(wire, pair);
  assert.deepEqual(parsed, {
    results:{
      L:{decision:'accepted', reason:answer.L_check, quote:''},
      R:{decision:'rejected', reason:answer.R_check, quote:answer.R_quote},
    },
    final:answer.final,
  });
  assert.deepEqual(Object.keys(parsed.results), pair);
  const steps = ['constructor','toString','1.b-3','review_ok','final','L'];
  const data = {final:'summary'};
  for (const step of steps) {
    data[step+'_ok'] = true;
    data[step+'_check'] = '10 + 5 = 15';
    data[step+'_quote'] = '';
  }
  assert.deepEqual(Object.keys(guardResponse(encode(data), steps).results), steps);
});

test('reject missing, unexpected and duplicate keys including escape-equivalent spellings', () => {
  const raw = encode(answer);
  for (const key of Object.keys(answer)) {
    const missing = {...answer};
    delete missing[key];
    assert.throws(() => parse(missing), invalid);
    assert.throws(() => parse({...missing, extra:true}), invalid);
    assert.throws(() => guardResponse('{'+encode(key)+':false,'+raw.slice(1), pair), invalid);
  }
  assert.throws(() => guardResponse('{"\\u004c_ok":false,'+raw.slice(1), pair), invalid);
  assert.throws(() => parse({...answer, extra:true}), invalid);
  for (const wire of [null, undefined, answer, '', '{', 'null', '[]', raw+raw, encode({results:{},final:'old'})])
    assert.throws(() => guardResponse(wire, pair), invalid);
});

test('never coerce approval, accept hidden text, or combine incompatible decisions and quotes', () => {
  for (const value of [0, 1, null, 'true', 'false', {}, []])
    assert.throws(() => parse({...answer, L_ok:value}), invalid);
  for (const value of [null, 0, false, {}, [], '', '\t \n', '\u2800\u200b', '\ud800']) {
    assert.throws(() => parse({...answer, R_check:value}), invalid);
    assert.throws(() => parse({...answer, final:value}), invalid);
    assert.throws(() => parse({...answer, R_quote:value}), badQuote);
  }
  assert.throws(() => parse({...answer, L_check:'A'.repeat(321)}), invalid);
  assert.throws(() => parse({...answer, R_quote:'A'.repeat(1201)}), badQuote);
  for (const value of [null, 0, false, {}, [], ' ', '12:00'])
    assert.throws(() => parse({...answer, L_quote:value}), badQuote);
});
