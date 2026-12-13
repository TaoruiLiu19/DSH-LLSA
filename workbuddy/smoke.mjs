// Run the two real installers against temporary profiles only. Each installer
// probes its selected five-tool server in a separate disposable archive.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Archive as PluginArchive } from '../packages/codex/leanlink/store.mjs';
import { Archive as LocalArchive } from '../packages/leanlink-mcp/bin/store.mjs';
import { Archive as ExpertArchive } from './expert/bin/leanlink/store.mjs';

const root = import.meta.dirname;
const expert = join(root, 'expert', 'bin');
const run = (file, args, env) => execFileSync(process.execPath, [file, ...args], {
  env, encoding: 'utf8', timeout: 30000, windowsHide: true,
});
const server = process.argv.find(value => value.startsWith('--server='));
if (server) {
  console.log(run(join(expert, 'smoke.mjs'), [server], process.env).trim());
} else {
  for (const [setup, path] of [
    [join(root, 'install.mjs'), resolve(root, '../packages/leanlink-mcp/bin/server.mjs')],
    [join(expert, 'setup.mjs'), join(expert, 'leanlink', 'server.mjs')],
  ]) {
    const profile = mkdtempDisposableSync(join(tmpdir(), 'workbuddy profile-'));
    try {
      const config = join(profile.path, 'mcp.json');
      const env = { CODEX_LEANLINK_HOME: join(profile.path, 'custom'), CODEX_LEANLINK_WORKSPACE: 'pin' };
      const other = { command: 'unchanged' };
      const initial = JSON.stringify({ mcpServers: { other, leanlink: { command: 'old', env } } });
      writeFileSync(config, initial);
      const install = () => run(setup, [], { ...process.env, ...env, WORKBUDDY_CONFIG_DIR: profile.path });
      const output = install();
      assert.match(output, /"ok":true/);
      const actual = readFileSync(config, 'utf8');
      assert.deepEqual(JSON.parse(actual), { mcpServers: { other, leanlink: { command: process.execPath, args: [path], env } } });
      assert(existsSync(join(profile.path, 'skills', 'leanlink-collab', 'SKILL.md')));
      install();
      assert.equal(readFileSync(config, 'utf8'), actual);
      const backups = readdirSync(profile.path).filter(name => name.startsWith('mcp.json.backup-'));
      assert.equal(backups.length, 1);
      assert.equal(readFileSync(join(profile.path, backups[0]), 'utf8'), initial);
      assert.equal(existsSync(env.CODEX_LEANLINK_HOME), false);
      console.log('PASS isolated installer, idempotence and five local tools', setup);
    } finally { profile.remove(); }
  }

  // Open the same database in both orders. Import only the plugin's SQLite
  // implementation, with neither model infrastructure nor a file workspace.
  for (const [Writer, Reader] of [[LocalArchive, PluginArchive], [PluginArchive, ExpertArchive]]) {
    const home = mkdtempDisposableSync(join(tmpdir(), 'workbuddy-shared-'));
    const common = { workspace: 'pin', run: 'plain' };
    const input = { ...common, opId: 'input', expectedVersion: 0, text: 'old input' };
    try {
      const a = new Writer(home.path, 'pin');
      let ref;
      try {
        ref = a.submit(input).ref;
        a.checkpoint({ ...common, opId: 'result', inputVersion: 1, step: 'left', text: 'answer', kind: 'result' });
      } finally { a.close(); }
      const b = new Reader(home.path, 'pin');
      try {
        assert.equal(b.submit(input).ref, ref);
        assert.equal(b.read({ ...common, ref, start: 0, bytes: 96 }).text, input.text);
        const rows = b.lookup({ ...common, afterSeq: 0, limit: 12 }).entries;
        assert.equal(rows.length, 2);
        b.review({ ...common, opId: 'audit', ref: rows[1].ref, decision: 'accepted', reason: 'verified' });
      } finally { b.close(); }
      const c = new PluginArchive(home.path, 'pin');
      let planRef;
      try {
        assert.equal(c.lookup(common).entries.at(-1).decision, 'accepted');
        planRef = c.submit({ ...input, run: 'planned', steps: ['A'] }).ref;
      } finally { c.close(); }
      const d = new LocalArchive(home.path, 'pin');
      try {
        assert.equal(d.read({ ...common, run: 'planned', ref: planRef, start: 0, bytes: 96 }).text, input.text);
        assert.throws(() => d.submit({ ...input, run: 'planned', expectedVersion: 1, opId: 'overwrite' }), { code: 'MANAGED_RUN' });
        assert.equal(d.run('pin', 'planned').input_version, 1);
      } finally { d.close(); }
    } finally { home.remove(); }
  }
  console.log('PASS shared archive, plain reviews and managed run protection');
}
