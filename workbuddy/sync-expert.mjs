#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const coreSource = join(repoRoot, 'packages', 'codex', 'leanlink');
const expertDir = join(here, 'expert');
const expertCore = join(expertDir, 'bin', 'leanlink');
const npmDir = join(repoRoot, 'packages', 'leanlink-mcp');
const npmCore = join(npmDir, 'bin');
const skillSource = join(here, 'skill');
const skillTarget = join(expertDir, 'skills', 'leanlink-collab');
const sourcesPath = join(expertCore, 'SOURCES.json');
const expertManifestPath = join(expertCore, 'manifest.json');

const checkOnly = process.argv.includes('--check');
const install = process.argv.includes('--install');
const version = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version;

const coreFiles = ['server.mjs', 'tools.mjs', 'store.mjs'];
const skillFiles = ['SKILL.md', 'references/tool-contract.md'];
const serverImport = "import manifest from '../.codex-plugin/plugin.json' with { type: 'json' };";
const expertImport = "import manifest from './manifest.json' with { type: 'json' };";
const npmImport = "import manifest from '../package.json' with { type: 'json' };";

const sha256 = value => createHash('sha256').update(value).digest('hex');

function generated(name, target, manifestImport) {
  let text = readFileSync(join(coreSource, name), 'utf8');
  if (name === 'server.mjs') {
    if (!text.includes(serverImport)) {
      throw new Error(`仓库核心的 server.mjs 导入语句变了：${serverImport}`);
    }
    text = text.replace(serverImport, manifestImport);
  }
  return `// Generated from packages/codex/leanlink/${name} — do not edit.\n${text}`;
}

function npmPackageJson() {
  return {
    name: '@dsh-llsa/leanlink-mcp',
    version,
    description: 'LeanLink MCP server for LLSA multi-agent collaboration',
    type: 'module',
    bin: { 'leanlink-mcp': './bin/server.mjs' },
    files: ['bin'],
    engines: { node: '>=24.11.0' },
    license: 'MIT',
    author: 'Taorui Liu',
    homepage: 'https://github.com/TaoruiLiu19/DSH-LLSA',
    repository: {
      type: 'git',
      url: 'https://github.com/TaoruiLiu19/DSH-LLSA.git',
      directory: 'packages/leanlink-mcp',
    },
  };
}

const npmReadme = `# @dsh-llsa/leanlink-mcp

LeanLink MCP 服务：给 LLSA 的多智能体协作提供版本化输入、短引用交接、验收记录和原文回查。

## 用 npx 直接跑

\`\`\`sh
npx -y @dsh-llsa/leanlink-mcp@${version}
\`\`\`

## 注册到 MCP 宿主

\`\`\`json
{
  "mcpServers": {
    "leanlink": {
      "command": "npx",
      "args": ["-y", "@dsh-llsa/leanlink-mcp@${version}"]
    }
  }
}
\`\`\`

Windows 下把 \`command\` 换成 \`npx.cmd\` 的绝对路径。归档目录默认 \`~/.leanlink-codex\`，可用 \`CODEX_LEANLINK_HOME\` 覆盖。

## 五个工具

\`leanlink_submit\` → \`leanlink_checkpoint\` → \`leanlink_lookup\` / \`leanlink_read\` → \`leanlink_review\`。参数细节见仓库 \`workbuddy/skill/references/tool-contract.md\`。

源码与问题反馈：https://github.com/TaoruiLiu19/DSH-LLSA
`;

function sourcesManifest() {
  return {
    generatedBy: 'workbuddy/sync-expert.mjs',
    core: 'packages/codex/leanlink',
    version,
    npmPackage: '@dsh-llsa/leanlink-mcp',
    files: coreFiles.map(name => ({
      name,
      sourceSha256: sha256(readFileSync(join(coreSource, name), 'utf8')),
      expertSha256: sha256(generated(name, 'expert', expertImport)),
      npmSha256: sha256(generated(name, 'npm', npmImport)),
    })),
    skillFiles: skillFiles.map(name => ({
      name,
      sourceSha256: sha256(readFileSync(join(skillSource, name), 'utf8')),
    })),
  };
}

function writeGenerated() {
  mkdirSync(expertCore, { recursive: true });
  mkdirSync(npmCore, { recursive: true });
  for (const name of coreFiles) {
    writeFileSync(join(expertCore, name), generated(name, 'expert', expertImport));
    writeFileSync(join(npmCore, name), generated(name, 'npm', npmImport));
  }
  writeFileSync(expertManifestPath, `${JSON.stringify({ name: 'leanlink-workbuddy-expert', version }, null, 2)}\n`);
  writeFileSync(sourcesPath, `${JSON.stringify(sourcesManifest(), null, 2)}\n`);
  writeFileSync(join(npmDir, 'package.json'), `${JSON.stringify(npmPackageJson(), null, 2)}\n`);
  writeFileSync(join(npmDir, 'README.md'), npmReadme);
  cpSync(skillSource, skillTarget, { recursive: true, force: true });
}

function verify() {
  const problems = [];
  const manifest = sourcesManifest();
  for (const item of manifest.files) {
    const expertPath = join(expertCore, item.name);
    const npmPath = join(npmCore, item.name);
    if (!existsSync(expertPath) || sha256(readFileSync(expertPath, 'utf8')) !== item.expertSha256) {
      problems.push(`专家包副本已漂移：workbuddy/expert/bin/leanlink/${item.name}`);
    }
    if (!existsSync(npmPath) || sha256(readFileSync(npmPath, 'utf8')) !== item.npmSha256) {
      problems.push(`npm 包副本已漂移：packages/leanlink-mcp/bin/${item.name}`);
    }
  }
  for (const item of manifest.skillFiles) {
    const path = join(skillTarget, item.name);
    if (!existsSync(path) || sha256(readFileSync(path, 'utf8')) !== item.sourceSha256) {
      problems.push(`专家包技能已漂移：skills/leanlink-collab/${item.name}`);
    }
  }
  if (!existsSync(sourcesPath) || readFileSync(sourcesPath, 'utf8') !== `${JSON.stringify(manifest, null, 2)}\n`) {
    problems.push('SOURCES.json 与当前来源不一致');
  }
  const pkgPath = join(npmDir, 'package.json');
  if (!existsSync(pkgPath) || sha256(readFileSync(pkgPath, 'utf8')) !== sha256(`${JSON.stringify(npmPackageJson(), null, 2)}\n`)) {
    problems.push('packages/leanlink-mcp/package.json 与生成结果不一致');
  }
  return problems;
}

if (checkOnly) {
  const problems = verify();
  if (problems.length) {
    console.error('专家包/npm 包同步校验失败：');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(`WORKBUDDY_EXPERT_IN_SYNC v${version} · @dsh-llsa/leanlink-mcp@${version}`);
} else {
  writeGenerated();
  const problems = verify();
  if (problems.length) {
    console.error('生成后仍有不一致：');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(`WORKBUDDY_EXPERT_SYNCED v${version} · @dsh-llsa/leanlink-mcp@${version}`);
}

if (install) {
  const configDir = process.env.WORKBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy');
  const target = join(configDir, 'plugins', 'marketplaces', 'my-experts', 'plugins', 'llsa-collab-team');
  cpSync(expertDir, target, { recursive: true, force: true });
  console.log(`WORKBUDDY_EXPERT_INSTALLED ${target}`);
}
