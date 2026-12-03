import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { getEncoding } from 'js-tiktoken';
import { codecInstructions, decodePacket, encodingInstructionDigest, selectEncoding } from '../packages/dsh-collab/src/protocol.js';

const records = count => Array.from({ length: count }, (_, index) => ({
  record_id: `row-${String(index + 1).padStart(3, '0')}`,
  renewal_status: index % 3 ? 'verified' : 'pending',
  approved_budget_cents: (index + 1) * 2850,
  assigned_review_team: index % 2 ? 'east' : 'west',
  evidence_location: `ledger/2026/entry-${index + 1}`,
}));
const log = 'INFO inventory validation completed without discrepancy';
const warning = 'WARN inventory validation found a missing source document';
const repeat = (value, count) => Array.from({ length: count }, () => value);
const fixtures = [
  { id: 'records-20', taskType: 'record-lookup', payload: records(20) },
  { id: 'records-5', taskType: 'record-lookup', payload: records(5) },
  { id: 'repeated-log', taskType: 'repeated-log', payload: [...repeat(log, 24), ...repeat(warning, 6)] },
  { id: 'mixed-log', taskType: 'repeated-log', payload: Array.from({ length: 10 }, (_, index) => [log, warning + ' batch ' + index]).flat() },
  { id: 'nested-object', taskType: 'record-lookup', payload: { invoice: { id: '001', totals: { net: 0, tax: null } }, lines: records(3) } },
  { id: 'single-record', taskType: 'record-lookup', payload: records(1)[0] },
  { id: 'tiny-records', taskType: 'record-lookup', payload: [{ id: 'a', ok: true }, { id: 'b', ok: false }] },
  { id: 'tiny-text', taskType: 'repeated-log', payload: 'ok' },
];

const modelProfile = 'offline-benchmark';
const evidence = [['table', 'record-lookup'], ['rle', 'repeated-log']].map(([codec, taskType]) => ({
  evidenceId: `bench-${codec}`, source: 'synthetic_fixture', modelProfile, taskType, codec, version: 1,
  instructionsDigest: encodingInstructionDigest(codecInstructions(codec)),
  sampleCount: 5, baselineCorrect: true, encodedCorrect: true,
}));
const tokenizers = ['o200k_base', 'cl100k_base'];
const rows = tokenizers.flatMap(tokenizer => {
  const encoder = getEncoding(tokenizer);
  return fixtures.map(({ id, taskType, payload }) => {
    const options = { modelProfile, taskType, countTokens: text => encoder.encode(text, [], []).length, counterName: tokenizer };
    const production = selectEncoding(payload, options);
    // Exercise the selector's test-only quality gate. This is not provider quality evidence.
    const selected = selectEncoding(payload, { ...options, qualityEvidence: evidence, testOnlyAllowSyntheticEvidence: true });
    if (!isDeepStrictEqual(decodePacket(selected.packet), payload)) throw new Error(`Round trip failed: ${id}`);
    const { baselineTokens, selectedTokens, instructionTokens, savingsTokens } = selected.metrics;
    return { fixture: id, tokenizer, codec: selected.codec, baselineTokens, selectedTokens, instructionTokens, savingsTokens,
      codecWithoutQualityEvidence: production.codec };
  });
});

const result = JSON.stringify({
  measurement: 'offline_model_facing_tokens_including_codec_instructions',
  qualityEvidence: 'synthetic_fixture_test_gate_only',
  denominator: 'plain_json_tokens_for_the_same_fixture_and_tokenizer',
  rows,
}, null, 2) + '\n';
const target = new URL('./results.json', import.meta.url);
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8').replace(/\r\n/g, '\n') !== result) {
    throw new Error('bench/results.json is out of date. Run npm run bench.');
  }
} else {
  writeFileSync(target, result);
  console.table(rows);
}
console.log(`Verified ${rows.length} encoding measurements.`);
