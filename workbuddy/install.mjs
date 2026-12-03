#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const server = join(repoRoot, 'packages', 'codex', 'leanlink', 'server.mjs');
const smoke = join(here, 'smoke.mjs');
const sourceSkill = join(here, 'skill');
const configDir = process.env.WORKBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy');
const mcpPath = join(configDir, 'mcp.json');
const skillDir = join(configDir, 'skills', 'leanlink-collab');

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 11)) {
  console.error(`需要 Node.js >= 24.11.0，当前为 ${process.versions.node}`);
  process.exit(1);
}
for (const file of [server, smoke, join(sourceSkill, 'SKILL.md')]) {
  if (!existsSync(file)) {
    console.error(`缺少文件：${file}`);
    process.exit(1);
  }
}

mkdirSync(configDir, { recursive: true });
let config = { mcpServers: {} };
if (existsSync(mcpPath)) {
  try {
    config = JSON.parse(readFileSync(mcpPath, 'utf8'));
  } catch (error) {
    console.error(`无法解析 ${mcpPath}：${error.message}`);
    process.exit(1);
  }
}
if (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) {
  config.mcpServers = {};
}

const desired = { command: process.execPath, args: [server] };
const current = config.mcpServers.leanlink;
if (JSON.stringify(current) !== JSON.stringify(desired)) {
  if (current) {
    const backup = `${mcpPath}.backup-${Date.now()}`;
    writeFileSync(backup, readFileSync(mcpPath));
    console.log(`已有 leanlink 配置不一致，原文件备份到 ${backup}`);
  }
  config.mcpServers.leanlink = desired;
  writeFileSync(mcpPath, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`已写入 MCP 配置：${mcpPath}`);
} else {
  console.log(`MCP 配置已存在且一致：${mcpPath}`);
}

mkdirSync(dirname(skillDir), { recursive: true });
cpSync(sourceSkill, skillDir, { recursive: true, force: true });
console.log(`已安装协作技能：${skillDir}`);

console.log('正在做端到端冒烟验证…');
const output = execFileSync(process.execPath, [smoke, `--server=${server}`], { encoding: 'utf8' }).trim();
console.log(output);

console.log('\n安装完成。还需一步人工操作：');
console.log('  打开 WorkBuddy 连接器管理页 → 自定义连接器 → 找到 leanlink → 点击 Trust。');
console.log('  然后新开会话，直接说“用 LeanLink 让两个子 Agent 核对这两份资料”即可。');
