#!/usr/bin/env node
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const expertDir = resolve(here, '..');
const bundledServer = join(here, 'leanlink', 'server.mjs');
const smoke = join(here, 'smoke.mjs');
const sourcesPath = join(here, 'leanlink', 'SOURCES.json');
const sourceSkill = join(expertDir, 'skills', 'leanlink-collab');
const configDir = process.env.WORKBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy');
const mcpPath = join(configDir, 'mcp.json');
const skillDir = join(configDir, 'skills', 'leanlink-collab');
const npmDir = join(configDir, 'leanlink-npm');

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 11)) {
  console.error(`LLSA 协作团需要 Node.js >= 24.11.0，当前为 ${process.versions.node}`);
  process.exit(1);
}
for (const file of [bundledServer, smoke, sourcesPath, join(sourceSkill, 'SKILL.md')]) {
  if (!existsSync(file)) {
    console.error(`专家包缺少文件：${file}`);
    process.exit(1);
  }
}

const sources = JSON.parse(readFileSync(sourcesPath, 'utf8'));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const drift = sources.files.filter(item => {
  const path = join(here, 'leanlink', item.name);
  return !existsSync(path) || sha256(readFileSync(path, 'utf8')) !== item.expertSha256;
});
if (drift.length) {
  console.warn(`包内副本与来源清单不一致：${drift.map(item => item.name).join(', ')}`);
}

let server = bundledServer;
let serverSource = '包内副本';
const npmServer = join(npmDir, 'node_modules', '@dsh-llsa', 'leanlink-mcp', 'bin', 'server.mjs');
try {
  if (!existsSync(npmServer)) {
    const spec = `${sources.npmPackage}@${sources.version}`;
    const command = `npm install ${JSON.stringify(spec)} --prefix ${JSON.stringify(npmDir)} --no-audit --no-fund --silent`;
    execSync(command, { stdio: 'pipe', timeout: 120000 });
  }
  if (existsSync(npmServer)) {
    server = npmServer;
    serverSource = `npm ${sources.npmPackage}@${sources.version}`;
  }
} catch (error) {
  console.log(`npm 安装不可用，改用包内副本：${String(error.message).split('\n')[0]}`);
}

function writeConfig(target, label) {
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
  const desired = { command: process.execPath, args: [target] };
  if (JSON.stringify(config.mcpServers.leanlink) !== JSON.stringify(desired)) {
    if (config.mcpServers.leanlink) {
      const backup = `${mcpPath}.backup-${Date.now()}`;
      writeFileSync(backup, readFileSync(mcpPath));
      console.log(`已有 leanlink 配置不一致，原文件备份到 ${backup}`);
    }
    config.mcpServers.leanlink = desired;
    writeFileSync(mcpPath, `${JSON.stringify(config, null, 2)}\n`);
    console.log(`已写入 MCP 配置：${mcpPath}（${label}）`);
  } else {
    console.log(`MCP 配置已存在且一致：${mcpPath}（${label}）`);
  }
}

mkdirSync(dirname(skillDir), { recursive: true });
cpSync(sourceSkill, skillDir, { recursive: true, force: true });
console.log(`已安装协作技能：${skillDir}`);

writeConfig(server, serverSource);
try {
  const output = execFileSync(process.execPath, [smoke, `--server=${server}`], { encoding: 'utf8' }).trim();
  console.log(output);
} catch (error) {
  if (server !== bundledServer) {
    console.log('npm 包冒烟失败，回退到包内副本。');
    server = bundledServer;
    serverSource = '包内副本';
    writeConfig(server, serverSource);
    console.log(execFileSync(process.execPath, [smoke, `--server=${server}`], { encoding: 'utf8' }).trim());
  } else {
    throw error;
  }
}

console.log('\n自动配置完成。还剩一步人工操作：');
console.log('  打开 WorkBuddy 连接器管理页 → 自定义连接器 → 找到 leanlink → 点击 Trust。');
console.log('  点完后回来告诉我“已信任”，我就可以开始分工与验收。');
