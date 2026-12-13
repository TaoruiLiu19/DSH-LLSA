#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const here = import.meta.dirname;
const repoRoot = resolve(here, '..');
const expert = join(here, 'expert');
const npm = join(repoRoot, 'packages', 'leanlink-mcp');
const read = file => readFileSync(file, 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const json = data => JSON.stringify(data, null, 2) + '\n';
const { version } = JSON.parse(read(join(repoRoot, 'package.json')));
const pkg = JSON.parse(read(join(npm, 'package.json')));
if (pkg.version !== version || pkg.name !== '@dsh-llsa/leanlink-mcp' || pkg.bin?.['leanlink-mcp'] !== './bin/server.mjs') {
  throw new Error('Check the standalone MCP package name, version and executable');
}

const source = 'packages/leanlink-mcp/bin';
const files = ['server.mjs', 'tools.mjs', 'store.mjs'];
const manifestImport = "import manifest from '../package.json' with { type: 'json' };";
const expertImport = "import manifest from './manifest.json' with { type: 'json' };";
const skillFiles = ['SKILL.md', 'references/tool-contract.md'];
const outputs = new Map();

// Pin both the executable source and every generated copy. The standalone
// distribution deliberately has no dependency on the Codex inference runtime.
const manifest = {
  generatedBy: 'workbuddy/sync-expert.mjs', core: source, version, npmPackage: pkg.name,
  packageSha256: sha(read(join(npm, 'package.json'))),
  readmeSha256: sha(read(join(npm, 'README.md'))),
  files: files.map(name => {
    const src = read(join(npm, 'bin', name));
    let code = src;
    if (name === 'server.mjs') {
      if (!code.startsWith('#!/usr/bin/env node\n') || !code.includes(manifestImport)) {
        throw new Error('Missing npm executable header or manifest import');
      }
      code = code.slice(code.indexOf('\n') + 1).replace(manifestImport, expertImport);
    }
    const generated = `// Generated from ${source}/${name} — do not edit.\n${code}`;
    outputs.set('bin/leanlink/' + name, generated);
    return { name, npmSha256: sha(src), expertSha256: sha(generated) };
  }),
  skillFiles: skillFiles.map(name => {
    const src = read(join(here, 'skill', name));
    outputs.set('skills/leanlink-collab/' + name, src);
    return { name, sourceSha256: sha(src) };
  }),
};
outputs.set('bin/leanlink/manifest.json', json({ name: 'leanlink-workbuddy-expert', version }));
outputs.set('bin/leanlink/SOURCES.json', json(manifest));

if (!process.argv.includes('--check')) {
  for (const [name, value] of outputs) {
    const path = join(expert, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  }
}
const problems = [];
for (const [name, value] of outputs) {
  const path = join(expert, name);
  if (!existsSync(path) || read(path) !== value) problems.push(name);
}
for (const [dir, expected] of [
  [join(npm, 'bin'), files],
  [join(expert, 'bin', 'leanlink'), [...files, 'manifest.json', 'SOURCES.json']],
]) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (!item.isFile() || !expected.includes(item.name)) problems.push(join(dir, item.name));
  }
}
if (problems.length) throw new Error('Standalone MCP distribution drift: ' + problems.join(', '));
console.log(`WORKBUDDY_EXPERT_IN_SYNC v${version} · ${pkg.name}@${version}`);

if (process.argv.includes('--install')) {
  const configDir = process.env.WORKBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy');
  const target = join(configDir, 'plugins', 'marketplaces', 'my-experts', 'plugins', 'llsa-collab-team');
  cpSync(expert, target, { recursive: true, force: true });
  console.log(`WORKBUDDY_EXPERT_INSTALLED ${target}`);
}
