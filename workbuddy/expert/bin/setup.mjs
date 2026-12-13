#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const read = file => readFileSync(file, 'utf8');
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);

export function install({ npmRoot } = {}) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 11)) throw new Error('需要 Node.js >= 24.11.0');
  const here = import.meta.dirname;
  const bundled = join(here, 'leanlink');
  const source = npmRoot ? join(npmRoot, 'bin') : bundled;
  const server = join(source, 'server.mjs');
  const skill = join(here, '..', 'skills', 'leanlink-collab');
  const manifest = JSON.parse(read(join(bundled, 'SOURCES.json')));
  const check = (file, expected) => {
    if (digest(file) !== expected) throw new Error('文件与来源记录不一致 ' + file);
  };
  if (npmRoot) check(join(npmRoot, 'package.json'), manifest.packageSha256);
  else if (JSON.parse(read(join(bundled, 'manifest.json'))).version !== manifest.version) {
    throw new Error('专家包版本与来源记录不一致');
  }
  for (const name of ['server.mjs', 'tools.mjs', 'store.mjs']) {
    const entry = manifest.files.find(item => item.name === name);
    check(join(source, name), npmRoot ? entry?.npmSha256 : entry?.expertSha256);
  }
  for (const name of ['SKILL.md', 'references/tool-contract.md']) {
    check(join(skill, name), manifest.skillFiles.find(item => item.name === name)?.sourceSha256);
  }

  const configDir = process.env.WORKBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy');
  const mcpPath = join(configDir, 'mcp.json');
  const config = existsSync(mcpPath) ? JSON.parse(read(mcpPath)) : {};
  if (!object(config) || (config.mcpServers !== undefined && !object(config.mcpServers))) {
    throw new Error('请检查现有 MCP 配置 ' + mcpPath);
  }
  config.mcpServers ??= {};
  // Validate the actual executable in a temporary archive before editing the host.
  const output = execFileSync(process.execPath, [join(here, 'smoke.mjs'), '--server=' + server],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim();
  console.log(output);

  const previous = config.mcpServers.leanlink;
  const desired = { command: process.execPath, args: [server] };
  // A pinned workspace or custom archive must survive an upgrade.
  if (object(previous?.env)) desired.env = previous.env;
  mkdirSync(configDir, { recursive: true });
  if (JSON.stringify(previous) !== JSON.stringify(desired)) {
    if (previous !== undefined) {
      const backup = mcpPath + '.backup-' + Date.now();
      writeFileSync(backup, readFileSync(mcpPath), { flag: 'wx', mode: 0o600 });
      console.log('已备份原配置 ' + backup);
    }
    config.mcpServers.leanlink = desired;
    writeFileSync(mcpPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  }
  const target = join(configDir, 'skills', 'leanlink-collab');
  mkdirSync(dirname(target), { recursive: true });
  cpSync(skill, target, { recursive: true, force: true });
  console.log('已配置本地归档服务 ' + server);
  console.log('在 WorkBuddy 的连接器管理页找到 leanlink，确认 Trust 后新开会话。');
}

if (import.meta.main) install();
