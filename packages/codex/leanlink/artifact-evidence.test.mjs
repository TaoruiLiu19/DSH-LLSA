import assert from 'node:assert/strict';
import test from 'node:test';
import { buildArtifactEvidence } from './artifact-evidence.mjs';

const file = (ref, text, sections) => ({ ref, path: ref + '.md', text, sections });
const length = text => Buffer.byteLength(text);

function assertExact(result, files) {
  let bytes = 0;
  for (const [index, item] of result.items.entries()) {
    const source = Buffer.from(files[index].text);
    assert.equal(item.ref, files[index].ref);
    assert.equal(item.path, files[index].path);
    for (const section of item.sections) {
      if (section.status === 'unchanged') {
        const { ref, text } = files[index].prior;
        assert.equal(section.priorRef, ref);
        assert.equal(Object.hasOwn(section, 'text'), false);
        assert.ok(section.start >= 0 && section.end > section.start && section.end <= source.length);
        assert.ok(Buffer.from(text).includes(source.subarray(section.start, section.end)));
        continue;
      }
      if (!['complete', 'partial'].includes(section.status)) {
        assert.equal(Object.hasOwn(section, 'text'), false);
        assert.equal(Object.hasOwn(section, 'start'), false);
        assert.equal(Object.hasOwn(section, 'end'), false);
        continue;
      }
      const content = section.text ?? '';
      assert.deepEqual(Buffer.from(content), source.subarray(section.start, section.end));
      assert.equal(length(content), section.end - section.start);
      if (section.end < source.length) assert.notEqual(source[section.end] & 0xc0, 0x80);
      bytes += length(content);
    }
  }
  assert.equal(result.evidenceBytes, bytes);
  assert.ok(bytes <= result.maxBytes);
}

test('emits exact CRLF and UTF-8 byte ranges including a heading and its nested content', () => {
  const intro = '\ufeff# 起点\r\n说明🙂\r\n\r\n';
  const section = '  ## 主题 ##\r\n真实内容🙂\r\n### 子项\r\n子项内容\r\n\r\n';
  const final = '## 最后\r\n报告。';
  const files = [file('doc', intro + section + final, ['主题', '子项', '最后'])];
  const result = buildArtifactEvidence(files, 1024);
  const [main, nested, last] = result.items[0].sections;
  assert.deepEqual(main, {
    heading: '主题', status: 'complete', text: section, start: length(intro), end: length(intro + section),
  });
  assert.equal(nested.text, '### 子项\r\n子项内容\r\n\r\n');
  assert.equal(nested.end, main.end);
  assert.equal(last.text, final);
  assert.equal(last.start, main.end);
  assertExact(result, files);
});

test('keeps a BOM at the start of an exact slice while excluding it from title matching', () => {
  const text = '\ufeff# Title\nBody\n';
  const files = [file('bom', text, ['Title'])];
  const result = buildArtifactEvidence(files, 1024);
  assert.deepEqual(result.items[0].sections, [{
    heading: 'Title', status: 'complete', text, start: 0, end: length(text),
  }]);
  assertExact(result, files);
});

test('shares one budget between source ranges and Markdown sections with exact UTF-8 continuation', () => {
  const code = { ref: 'code', path: 'index.mjs', text: 'a🙂b\r\nc', range: { bytes: 8 } };
  const notes = file('doc', '## Usage\r\nRun this\r\n', ['Usage']);
  const first = buildArtifactEvidence([code, notes], 10);
  assert.deepEqual(first.items[0].range, { status: 'partial', start: 0, end: 5, totalBytes: 9, nextStart: 5, text: 'a🙂' });
  assert.equal(first.evidenceBytes, 10);
  const rest = buildArtifactEvidence([{ ...code, range: { start: 5, bytes: 4 } }, notes], 32);
  assert.deepEqual(rest.items[0].range, { status: 'complete', start: 5, end: 9, totalBytes: 9, nextStart: null, text: 'b\r\nc' });
  assert.equal(rest.items[1].sections[0].text, notes.text);
  assert.equal(rest.evidenceBytes, 4 + length(notes.text));
  const bounded = buildArtifactEvidence([{ ...code, range: { start: 1, bytes: 1 } }], 4);
  assert.equal(bounded.items[0].range.text, '🙂');
  assert.equal(bounded.items[0].range.nextStart, 5);
  assert.throws(() => buildArtifactEvidence([{ ...code, range: { start: 2, bytes: 4 } }], 16), { code: 'INVALID_CURSOR' });
  assert.throws(() => buildArtifactEvidence([{ ...code, sections: ['Usage'] }], 16), { code: 'INVALID_ARGUMENT' });
  const withoutProof = buildArtifactEvidence([{ ...code, prior: { ref: 'old', text: code.text } }], 16);
  assert.equal(withoutProof.items[0].range.text, 'a🙂b\r\n');
});

test('ignores headings inside both kinds of fences and marks genuine duplicate headings ambiguous', () => {
  const exact = [
    '~~~md', '## Real', '~~~',
    '## Real', 'Visible',
    '\x60\x60\x60\x60markdown', '## Hidden', '\x60\x60\x60', '## Real', '\x60\x60\x60\x60',
    '~~~md', '## Real', '~~~still open', '## Hidden', '~~~~',
  ].join('\n') + '\n';
  const text = exact + '## Duplicate\nFirst\n### Duplicate\nOther level\n## real\nDifferent case\n';
  const files = [file('fences', text, ['Real', 'Hidden', 'Duplicate', 'real'])];
  const result = buildArtifactEvidence(files, 1024);
  const [real, hidden, duplicate, lower] = result.items[0].sections;
  assert.equal(real.status, 'complete');
  assert.equal(real.text, exact.slice(exact.indexOf('## Real\nVisible')));
  assert.deepEqual(hidden, { heading: 'Hidden', status: 'missing' });
  assert.deepEqual(duplicate, { heading: 'Duplicate', status: 'ambiguous' });
  assert.equal(lower.text, '## real\nDifferent case\n');
  assertExact(result, files);
});

test('ignores headings and fences in HTML comments without changing the bytes of visible evidence', () => {
  const commented = [
    '<!--',
    '## Review',
    'This text is hidden.',
    'Alternate',
    '=========',
    '~~~markdown',
    '-->',
    '',
  ].join('\r\n');
  const visible = '## Visible <!-- note -->\r\n细节。\r\n';
  const files = [file('comment', commented + visible, ['Review', 'Alternate', 'Visible'])];
  const result = buildArtifactEvidence(files, 1024);
  assert.deepEqual(result.items[0].sections, [
    { heading: 'Review', status: 'missing' },
    { heading: 'Alternate', status: 'missing' },
    { heading: 'Visible', status: 'complete', text: visible, start: length(commented), end: length(commented + visible) },
  ]);
  assertExact(result, files);
});

test('preserves inline-code comment literals in heading matching and returned evidence', () => {
  const title = '示例 `<!-- literal -->`';
  const section = '## ' + title + ' <!-- hidden -->\r\n可复核内容\r\n';
  const document = '# 总览\r\n' + section + '## 下一节\r\n其他内容\r\n';
  const result = buildArtifactEvidence([file('doc', document, [title, '示例'])], 256);
  assert.deepEqual(result.items[0].sections, [
    { heading: title, status: 'complete', text: section, start: length('# 总览\r\n'), end: length('# 总览\r\n' + section) },
    { heading: '示例', status: 'missing' },
  ]);
});

test('recognizes unindented Setext titles and uses peer and parent Setext headings as boundaries', () => {
  const review = [
    '## Review',
    'Visible proof.',
    '    Unrelated code caption',
    '---',
    '- Unrelated list caption',
    '---',
    '',
  ].join('\n') + '\n';
  const peer = 'Unrelated peer\n-----------------\nIts body.\n';
  const parent = 'Afterwards\n==========\nEnd.';
  const files = [file('setext', review + peer + parent, ['Review', 'Unrelated peer', 'Afterwards', 'Unrelated code caption'])];
  const result = buildArtifactEvidence(files, 1024);
  const [first, second, third, missing] = result.items[0].sections;
  assert.deepEqual(first, { heading: 'Review', status: 'complete', text: review, start: 0, end: length(review) });
  assert.equal(second.text, peer);
  assert.equal(second.start, length(review));
  assert.equal(second.end, length(review + peer));
  assert.equal(third.text, parent);
  assert.deepEqual(missing, { heading: 'Unrelated code caption', status: 'missing' });
  assertExact(result, files);
});

test('matches NFC-equivalent titles while preserving source normalization and detecting ambiguity', () => {
  const visible = 'Cafe\u0301\n=====\n正文。\n';
  const files = [
    file('nfc', visible, ['Café']),
    file('ambiguous', '## Café\nA\n\nCafe\u0301\n-----\nB\n', ['Café']),
  ];
  const result = buildArtifactEvidence(files, 1024);
  assert.deepEqual(result.items[0].sections, [
    { heading: 'Café', status: 'complete', text: visible, start: 0, end: length(visible) },
  ]);
  assert.deepEqual(result.items[1].sections, [{ heading: 'Café', status: 'ambiguous' }]);
  assert.throws(() => buildArtifactEvidence([file('twin', visible, ['Café', 'Cafe\u0301'])], 1024),
    { code: 'INVALID_ARGUMENT' });
  assertExact(result, files);
});

test('balances selected files before distributing across their available sections', () => {
  const many = ['A', 'B', 'C', 'D'].map(heading => '## ' + heading + '\n' + 'x'.repeat(90) + '\n').join('');
  const files = [
    file('first', many, ['A', 'B', 'C', 'D']),
    file('second', '## Shared\n' + '文'.repeat(70), ['Shared', 'Missing']),
  ];
  const result = buildArtifactEvidence(files, 80);
  const [first, second] = result.items;
  const firstBytes = first.sections.reduce((sum, section) => sum + length(section.text), 0);
  assert.ok(firstBytes >= 40 && firstBytes <= 42);
  assert.ok(length(second.sections[0].text) >= 38);
  assert.ok(first.sections.every(section => section.status === 'partial' && section.text.length >= 10));
  assert.deepEqual(second.sections[1], { heading: 'Missing', status: 'missing' });
  assertExact(result, files);
});

test('gives spare quota from short sections to longer sections and preserves character boundaries', () => {
  const files = [
    file('one', '# A\n# B\n🙂汉🙂', ['A', 'B']),
    file('two', '# C\n', ['C']),
  ];
  for (let budget = 1; budget <= 30; budget++) {
    const result = buildArtifactEvidence(files, budget);
    assertExact(result, files);
  }
  const result = buildArtifactEvidence(files, 14);
  assert.equal(result.items[0].sections[0].status, 'complete');
  assert.equal(result.items[0].sections[1].status, 'partial');
  assert.equal(result.items[1].sections[0].status, 'complete');
  assert.equal(result.evidenceBytes, 12);
  const tiny = buildArtifactEvidence(files, 1);
  assert.ok(tiny.items.flatMap(item => item.sections).some(section =>
    section.start === section.end && section.status === 'partial' && !Object.hasOwn(section, 'text')));
});

test('reuses identical full CRLF sections from a prior BLOB even when their position shifts', () => {
  const section = '## 核验\r\n记录🙂\r\n\r\n';
  const prefix = '# 新增总览\r\n有不同的 Unicode 前缀。\r\n';
  const current = file('new', prefix + section + '## Next\r\nChanged body\r\n', ['核验']);
  current.prior = { ref: 'old', text: Uint8Array.from(Buffer.from('# Old\r\n' + section + '## Next\r\nOld body\r\n')) };
  const result = buildArtifactEvidence([current], 1);
  assert.deepEqual(result, {
    items: [{ ref: 'new', path: 'new.md', sections: [{
      heading: '核验', status: 'unchanged', priorRef: 'old', start: length(prefix), end: length(prefix + section),
    }]}],
    evidenceBytes: 0,
    maxBytes: 1,
  });
  assertExact(result, [current]);
});

test('does not reuse a matching prefix, and unchanged windows leave the full text budget for changes', () => {
  const unchanged = '## Same\nExactly the same.\n\n';
  const before = '## Changed\nA long and identical prefix across this section.\nDifferent OLD tail.\n';
  const after = before.replace('OLD', 'NEW');
  const current = file('new', unchanged + after, ['Same', 'Changed']);
  current.prior = { ref: 'old', text: unchanged + before };
  const result = buildArtifactEvidence([current], 32);
  const [same, changed] = result.items[0].sections;
  assert.equal(same.status, 'unchanged');
  assert.deepEqual(changed, {
    heading: 'Changed', status: 'partial', text: after.slice(0, 32), start: length(unchanged), end: length(unchanged) + 32,
  });
  assert.equal(result.evidenceBytes, 32);
  assertExact(result, [current]);
  const full = buildArtifactEvidence([current], 1024);
  assert.equal(full.items[0].sections[1].status, 'complete');
  assert.equal(full.items[0].sections[1].text, after);
  assertExact(full, [current]);
});

test('requires byte equality even for normalized titles and equivalent line endings', () => {
  const current = file('new', '## Café\r\n相同的文字\r\n', ['Café']);
  for (const priorText of ['## Café\n相同的文字\n', '## Cafe\u0301\r\n相同的文字\r\n']) {
    current.prior = { ref: 'old', text: priorText };
    const result = buildArtifactEvidence([current], 1024);
    assert.deepEqual(result.items[0].sections[0], {
      heading: 'Café', status: 'complete', text: current.text, start: 0, end: length(current.text),
    });
    assertExact(result, [current]);
  }
});

test('does not reuse sections that are missing or ambiguous in either source', () => {
  const current = file('new', [
    '## PriorMissing', 'New', '## PriorAmbiguous', 'Same',
    '## CurrentAmbiguous', 'Same', '## CurrentAmbiguous', 'Same',
  ].join('\n') + '\n', ['PriorMissing', 'PriorAmbiguous', 'CurrentMissing', 'CurrentAmbiguous']);
  current.prior = { ref: 'old', text: [
    '## PriorAmbiguous', 'Same', '## PriorAmbiguous', 'Same',
    '## CurrentMissing', 'Old', '## CurrentAmbiguous', 'Same',
  ].join('\n') + '\n' };
  const result = buildArtifactEvidence([current], 1024);
  const [fromMissing, fromAmbiguous, missing, ambiguous] = result.items[0].sections;
  assert.equal(fromMissing.status, 'complete');
  assert.equal(fromAmbiguous.status, 'complete');
  assert.deepEqual(missing, { heading: 'CurrentMissing', status: 'missing' });
  assert.deepEqual(ambiguous, { heading: 'CurrentAmbiguous', status: 'ambiguous' });
  assert.ok(result.items[0].sections.every(section => !Object.hasOwn(section, 'priorRef')));
  assertExact(result, [current]);
});

test('checks selections and limits without exposing source text in errors', () => {
  const good = file('good', '# Title\ntext', ['Title']);
  const invalid = { code: 'INVALID_ARGUMENT' };
  for (const selections of [[], Array(13).fill(good), [good, good], [null],
    [file('empty', 'content', [])], [file('dup', '# H', ['H', 'H'])],
    [file('too-many', '# H', ['A', 'B', 'C', 'D', 'E'])],
    [file('layout', 'text', ['  H'])],
    [file('invalid-utf8', '\ud800', ['H'])]]) {
    assert.throws(() => buildArtifactEvidence(selections, 255), invalid);
  }
  for (const maxBytes of [0, -1, 1_048_577, 2.5, NaN]) {
    assert.throws(() => buildArtifactEvidence([good], maxBytes), invalid);
  }
  for (const prior of [null, {}, { ref: 'old' }, { ref: 'old', text: '\ud800' },
    { ref: 'old', text: Uint8Array.of(0xff) }, { ref: 'old', text: 'x'.repeat(1_048_577) }]) {
    assert.throws(() => buildArtifactEvidence([{ ...good, prior }], 255), invalid);
  }
});
