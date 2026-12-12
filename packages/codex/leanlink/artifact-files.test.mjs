import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { artifactFingerprint, checkArtifactText, publishArtifact, validateArtifactOutputs } from './artifact-files.mjs';

function fixture(t) {
  const base = realpathSync(tmpdir());
  const folder = mkdtempSync(join(base, 'leanlink-artifacts-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

const digest = body => createHash('sha256').update(body).digest('hex');
const code = code => ({ code });

test('normalizes declared paths and heading names without mutating the requested checks', () => {
  const request = [{
    step: 'day1',
    path: 'guide\\day1.md',
    checks: { headings: ['## 三个概念'], relativeLinks: ['examples\\intro.md'] },
  }];
  assert.deepEqual(validateArtifactOutputs(request), [{
    step: 'day1',
    path: 'guide/day1.md',
    checks: { headings: ['三个概念'], relativeLinks: ['examples/intro.md'] },
  }]);
  assert.equal(request[0].path, 'guide\\day1.md');
});

test('validates optional bounded repair contracts without changing legacy outputs', () => {
  const output = { step: 'a', path: 'a.md' };
  assert.deepEqual(validateArtifactOutputs([output]), [output]);
  const rule = { id: 'exact-result', description: '用任务要求里的标识。' };
  for (const limit of [0, 3]) {
    const guarded = { ...output, repair: { limit, criteria: [rule] } };
    assert.deepEqual(validateArtifactOutputs([guarded]), [guarded]);
  }
  const withEvidence = { ...output, repair: { limit: 1, criteria: [{ ...rule, requiresEvidence: true }] } };
  assert.deepEqual(validateArtifactOutputs([withEvidence]), [withEvidence]);
  for (const repair of [
    null, { limit: -1, criteria: [] }, { limit: 4, criteria: [] }, { limit: 1 },
    { limit: 1, criteria: [rule, { ...rule, description: 'Duplicate ID' }] },
    { limit: 1, criteria: [{ ...rule, description: ' ' }] },
    { limit: 1, criteria: [{ ...rule, id: 'exact-result\n' }] },
    { limit: 1, criteria: [{ ...rule, requiresEvidence: 'true' }] },
  ]) assert.throws(() => validateArtifactOutputs([{ ...output, repair }]), code('INVALID_ARGUMENT'));
});

test('rejects duplicate identities, nonportable paths, and invalid rule declarations', () => {
  const paths = [
    'folder/../outside', 'folder\\..\\outside', '../outside', '/rooted', '\\\\host\\share\\file',
    'E:\\absolute', 'C:relative', 'data.txt:stream', 'dir//file', './outline.md', 'dir/', 'dir/.',
    'NUL.md', 'AUX .txt', 'LPT².txt', 'folder /file', 'result.md.', 'has\0nul',
  ];
  for (const path of paths) {
    assert.throws(() => validateArtifactOutputs([{ step: 'one', path }]), code('INVALID_ARGUMENT'), path);
  }
  assert.throws(() => validateArtifactOutputs([{step: 'one', path: 'A.md'}, {step: 'two', path: 'a.md'}]), code('INVALID_ARGUMENT'));
  for (const paths of [['A', 'a/nested.md'], ['cafe\u0301/nested.md', 'café']]) {
    const outputs = paths.map((path, index) => ({ step: 'step' + index, path }));
    assert.throws(() => validateArtifactOutputs(outputs), code('INVALID_ARGUMENT'));
    assert.throws(() => validateArtifactOutputs(outputs.toReversed()), code('INVALID_ARGUMENT'));
  }
  assert.throws(() => validateArtifactOutputs([{step: 'One', path: 'a.md'}, {step: 'one', path: 'b.md'}]), code('INVALID_ARGUMENT'));
  assert.throws(() => validateArtifactOutputs([]), code('INVALID_ARGUMENT'));
  assert.throws(() => validateArtifactOutputs(Array(13).fill({step: 'one', path: 'a.md'})), code('INVALID_ARGUMENT'));
  for (const checks of [
    null,
    { unchecked: true },
    { headings: ['Intro', '## Intro'] },
    { markdownLists: [{ heading: 'Terms', count: 0.5 }] },
    { markdownLists: [{ heading: 'Terms', count: 3, maxDefinitionCharacters: 0 }] },
    { uniqueHttpsLinks: { heading: 'Sources', count: -1 } },
    { relativeLinks: ['https://example.com'] },
    { jsonRequiredKeys: ['id', 'id'] },
  ]) {
    assert.throws(() => validateArtifactOutputs([{ step: 'one', path: 'one.md', checks }]), code('INVALID_ARGUMENT'));
  }
});

test('checks Markdown sections, exact list shape, Unicode lengths, and distinct link targets', () => {
  const [output] = validateArtifactOutputs([{
    step: 'day',
    path: 'day.md',
    checks: {
      headings: ['主题', '三个概念', '两条来源'],
      markdownLists: [{ heading: '三个概念', count: 2, maxDefinitionCharacters: 4 }],
      uniqueHttpsLinks: { heading: '两条来源', count: 2 },
      relativeLinks: ['intro/a b.md'],
    },
  }]);
  const body = [
    '# 计划',
    '[先读](./intro/a%20b.md#reference)',
    '## 主题',
    '说明主题。',
    '## 三个概念',
    '- **术语甲**：甲 🐈，乙',
    '- **术语乙**：简短定义',
    '~~~markdown',
    '- **代码内术语**：不计入',
    '## 两条来源',
    '[代码内网址](https://example.test/hidden)',
    '~~~',
    '## 两条来源',
    '- [参考一](https://example.test/one(a))',
    '- [参考二](https://example.test/two)',
    '\x60[内联示例](https://example.test/ignored)\x60',
  ].join('\r\n');
  assert.deepEqual(checkArtifactText(output, Buffer.from(body)), []);
  const fail = body
    .replace('## 主题', '## 另一个主题')
    .replace('- **术语甲**：甲 🐈，乙', '- **术语甲**：甲 🐈，乙丙')
    .replace('- **术语乙**：简短定义', '- 术语乙：简短定义')
    .replace('https://example.test/two', 'https://example.test/one(a)#different-fragment')
    .replace('./intro/a%20b.md#reference', 'https://example.test/intro');
  assert.deepEqual(checkArtifactText(output, fail), [
    { path: 'day.md', code: 'missing_heading', heading: '主题' },
    { path: 'day.md', code: 'definition_too_long', heading: '三个概念', item: 1, expected: 4, actual: 5 },
    { path: 'day.md', code: 'list_item_format', heading: '三个概念', item: 2 },
    { path: 'day.md', code: 'https_link_count', heading: '两条来源', expected: 2, actual: 1 },
    { path: 'day.md', code: 'missing_relative_link', target: 'intro/a b.md' },
  ]);
});

test('ignores Markdown comment blocks without hiding genuine headings or counted content', () => {
  const [output] = validateArtifactOutputs([{
    step: 'day', path: 'day.md',
    checks: {
      headings: ['隐藏标题', 'Café', '示例 `<!-- literal -->`'],
      markdownLists: [{ heading: 'Café', count: 1 }],
      uniqueHttpsLinks: { heading: '来源', count: 1 },
      relativeLinks: ['hidden.md'],
    },
  }]);
  const body = [
    '<!--',
    '## 隐藏标题',
    '~~~',
    '-->',
    '## Cafe\u0301 <!-- keep the heading -->',
    '- **术语**：可见',
    ' <!--',
    '- **重复**：隐藏',
    '-->',
    '## 示例 `<!-- literal -->` <!-- ignored -->',
    '~~~',
    '<!-- the fence shields this opener',
    '~~~',
    '## 来源',
    '<!-- [隐藏](hidden.md) [隐藏网址](https://example.test/hidden) -->',
    '[可核查](https://example.test/public)',
  ].join('\r\n');
  assert.deepEqual(checkArtifactText(output, body), [
    { path: 'day.md', code: 'missing_heading', heading: '隐藏标题' },
    { path: 'day.md', code: 'missing_relative_link', target: 'hidden.md' },
  ]);
});

const [linkOutput] = validateArtifactOutputs([{
  step: 'links', path: 'links.md', checks: {
    uniqueHttpsLinks: { heading: 'Sources', count: 1 }, relativeLinks: ['notes.md'],
  },
}]);
const links = '[site](https://example.org/)\n[notes](notes.md)';
const linkIssues = body => checkArtifactText(linkOutput, '# Sources\n' + body).map(issue => issue.code);

test('ignores links inside inline comments and code spans across soft line breaks', () => {
  for (const body of [
    'Intro <!--\n' + links + '\n-->',
    '\x60sample\n' + links + '\n\x60',
    '\x60\x60sample \x60\n' + links + '\n\x60\x60',
    'Intro <!-- \x60\n' + links + '\n--> \x60',
    '~~~md\n' + links + '\n~~~',
    '> \x60sample\n> ' + links.replace('\n', '\n> ') + '\n> \x60',
  ]) {
    for (const newline of ['\n', '\r\n', '\r']) {
      assert.deepEqual(linkIssues(body.replaceAll('\n', newline)), ['https_link_count', 'missing_relative_link'], body);
    }
  }
});

test('distinguishes escaped links, literal image markers and escaped backslashes', () => {
  assert.deepEqual(linkIssues('[site](https://example.org/)\n\\[notes](notes.md)'), ['missing_relative_link']);
  assert.deepEqual(linkIssues('\\[site](https://example.org/)\n![notes](notes.md)'), ['https_link_count', 'missing_relative_link']);
  assert.deepEqual(linkIssues('\\\\[site](https://example.org/)\n\\![notes](notes.md)'), []);
  assert.deepEqual(linkIssues('[site](https://example.org/)\n[notes\\](notes.md)'), ['missing_relative_link']);
  assert.deepEqual(linkIssues('[site](https://example.org/\\)\n[notes](notes.md)'), ['https_link_count']);
});

test('keeps adjacent links and never joins inline spans across paragraph, heading or list boundaries', () => {
  for (const body of [
    links,
    '[site](https://example.org/) <!--\n[hidden](https://bad.test/)\n--> [notes](notes.md)',
    '[site](https://example.org/) \x60sample\n[hidden](https://bad.test/)\n\x60 [notes](notes.md)',
    '\\\x60sample\n' + links + '\n\x60',
    '\\<!--\n' + links + '\n-->',
    '\x60first\n\n' + links + '\n\x60',
    '\x60first\n## New section\n' + links + '\n\x60',
    '- \x60first\n- ' + links + '\n\x60',
    '\x60first\n> ' + links + '\n\x60',
    'unclosed <!--\n' + links,
  ]) assert.deepEqual(linkIssues(body), [], body);
});

test('Setext titles form separate sections for list and link rules', () => {
  const [output] = validateArtifactOutputs([{
    step: 'day', path: 'day.md',
    checks: {
      headings: ['概念', '补充条目', 'Café', '附录'],
      markdownLists: [{ heading: '概念', count: 2 }],
      uniqueHttpsLinks: { heading: 'Café', count: 1 },
    },
  }]);
  const body = [
    '## 概念',
    '- **甲**：第一条',
    '',
    '---',
    '',
    '- **乙**：第二条',
    '',
    '补充条目',
    '---',
    '- 内容不计入概念',
    '',
    'Cafe\u0301',
    '---',
    '[可核查](https://example.test/required)',
    '',
    '附录',
    '===',
    '[附录](https://example.test/appendix)',
  ].join('\n');
  assert.deepEqual(checkArtifactText(output, Buffer.from(body)), []);
  assert.deepEqual(checkArtifactText(output, body.replace('[可核查](https://example.test/required)', '缺少链接')), [
    { path: 'day.md', code: 'https_link_count', heading: 'Café', expected: 1, actual: 0 },
  ]);
});

test('checks JSON keys only on the root object and gives bounded text diagnostics', () => {
  const [output] = validateArtifactOutputs([{
    step: 'report', path: 'report.json', checks: { jsonRequiredKeys: ['version', '__proto__'] },
  }]);
  assert.deepEqual(checkArtifactText(output, '\ufeff{"version":null,"__proto__":false}'), []);
  assert.deepEqual(checkArtifactText(output, '{"nested":{"version":1}}'), [
    { path: 'report.json', code: 'missing_json_key', key: 'version' },
    { path: 'report.json', code: 'missing_json_key', key: '__proto__' },
  ]);
  assert.deepEqual(checkArtifactText(output, '[]'), [{ path: 'report.json', code: 'invalid_json_object' }]);
  for (const bad of ['', '  ', 'bad\0text', '\ud800', Uint8Array.of(0xff, 0xc0)]) {
    assert.equal(checkArtifactText(output, bad)[0].code, 'invalid_text');
  }
  assert.equal(checkArtifactText(output, '界'.repeat(350_000))[0].code, 'artifact_too_large');
});

test('keeps large validation failures compact without treating omitted issues as a pass', () => {
  const [output] = validateArtifactOutputs([{
    step: 'bad', path: 'bad.md', checks: { markdownLists: [{ heading: 'Terms', count: 30 }] },
  }]);
  const issues = checkArtifactText(output, '## Terms\n' + '- malformed\n'.repeat(30));
  assert.equal(issues.length, 25);
  assert.deepEqual(issues.at(-1), { path: 'bad.md', code: 'additional_issues', count: 6 });
});

test('publishes exact staged bytes once, detects a changed destination, and accepts an explicit new base', t => {
  const root = fixture(t);
  const path = 'guide/day.md';
  const file = join(root, path);
  const body = Buffer.from('\ufeff第一天 🐈\r\n');
  const receipt = { path, bytes: body.length, sha256: digest(body) };
  assert.equal(artifactFingerprint(root, path), null);
  assert.equal(existsSync(join(root, 'guide')), false);
  assert.deepEqual(publishArtifact(root, path, new Uint8Array(body), null), receipt);
  assert.deepEqual(readFileSync(file), body);
  assert.equal(artifactFingerprint(root, path), receipt.sha256);
  const original = lstatSync(file);
  assert.deepEqual(publishArtifact(root, path, body, null), receipt);
  assert.equal(lstatSync(file).mtimeMs, original.mtimeMs);
  assert.throws(() => publishArtifact(root, path, 'change', null), code('ARTIFACT_CONFLICT'));
  assert.throws(() => publishArtifact(root, 'missing/sub/day.md', 'change', receipt.sha256), code('ARTIFACT_CONFLICT'));
  assert.equal(existsSync(join(root, 'missing')), false);
  writeFileSync(file, 'new user edit');
  assert.throws(() => publishArtifact(root, path, 'change', receipt.sha256), code('ARTIFACT_CONFLICT'));
  assert.equal(readFileSync(file, 'utf8'), 'new user edit');
  assert.deepEqual(publishArtifact(root, path, 'change', digest('new user edit')), {
    path, bytes: 6, sha256: digest('change'),
  });
  assert.deepEqual(readdirSync(join(root, 'guide')), ['day.md']);
});

test('rejects a missing scope, unsafe targets, and oversized files without publishing', t => {
  const root = fixture(t);
  const file = join(root, 'large.md');
  writeFileSync(file, Buffer.alloc(1_048_577, 0x61));
  mkdirSync(join(root, 'directory'));
  assert.throws(() => artifactFingerprint(undefined, 'file.md'), code('ARTIFACT_SCOPE_REQUIRED'));
  assert.throws(() => publishArtifact('.', 'file.md', 'ok', null), code('ARTIFACT_SCOPE_REQUIRED'));
  assert.throws(() => artifactFingerprint(root, '../file.md'), code('INVALID_ARGUMENT'));
  assert.throws(() => artifactFingerprint(root, 'directory'), code('ARTIFACT_PATH_UNSAFE'));
  assert.throws(() => artifactFingerprint(root, 'large.md/child.md'), code('ARTIFACT_PATH_UNSAFE'));
  assert.throws(() => artifactFingerprint(root, 'large.md'), code('ARTIFACT_LIMIT'));
  assert.throws(() => publishArtifact(root, 'large.md', 'short', null), code('ARTIFACT_LIMIT'));
  assert.throws(() => publishArtifact(root, 'unwritten.md', Buffer.alloc(1_048_577, 0x61), null), code('ARTIFACT_LIMIT'));
  assert.throws(() => publishArtifact(root, 'unwritten.md', Uint8Array.of(255), null), code('INVALID_ARGUMENT'));
  assert.equal(existsSync(join(root, 'unwritten.md')), false);
});

test('rejects redirected directories and file links before reading or writing outside the workspace', t => {
  const folder = fixture(t);
  const root = join(folder, 'root');
  const outside = join(folder, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  const original = join(outside, 'existing.md');
  writeFileSync(original, 'external');
  const alias = join(root, 'alias');
  try {
    symlinkSync(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
      const systemDrive = process.env.SystemDrive ?? 'C:';
      const examples = [
        systemDrive + '\\Documents and Settings',
        systemDrive + '\\Users\\All Users',
      ];
      const existing = examples.find(path => {
        try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
      });
      if (!existing) {
        t.skip('The Windows process has no permission to create a directory junction');
        return;
      }
      const relative = basename(existing) + '/not-read.md';
      assert.throws(() => artifactFingerprint(dirname(existing), relative), code('ARTIFACT_PATH_UNSAFE'));
      assert.throws(() => artifactFingerprint(existing, 'not-read.md'), code('ARTIFACT_PATH_UNSAFE'));
      t.diagnostic('Tested an existing Windows junction through read-only fingerprint calls. Junction creation is disabled.');
      return;
    }
    throw error;
  }
  assert.throws(() => artifactFingerprint(root, 'alias/existing.md'), code('ARTIFACT_PATH_UNSAFE'));
  assert.throws(() => publishArtifact(root, 'alias/new.md', 'new', null), code('ARTIFACT_PATH_UNSAFE'));
  assert.throws(() => artifactFingerprint(alias, 'existing.md'), code('ARTIFACT_PATH_UNSAFE'));
  assert.equal(existsSync(join(outside, 'new.md')), false);
  try {
    symlinkSync(original, join(root, 'redirect.md'), 'file');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
      t.diagnostic('Windows file symlink creation requires developer mode or elevation. Directory junction checks ran.');
      return;
    }
    throw error;
  }
  assert.throws(() => artifactFingerprint(root, 'redirect.md'), code('ARTIFACT_PATH_UNSAFE'));
  assert.throws(() => publishArtifact(root, 'redirect.md', 'new', digest('external')), code('ARTIFACT_PATH_UNSAFE'));
  assert.equal(readFileSync(original, 'utf8'), 'external');
});
