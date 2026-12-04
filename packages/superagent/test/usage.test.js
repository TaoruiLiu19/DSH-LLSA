import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { collaborationStore, ticketUsage } from '../src/app/usage.ts'

const TICKET = 'ticket-abc'
const RUN = `super-${TICKET}-assignment-1`

/** Builds a profile layout with a collaboration store holding one ticket's run. */
function fixture(t) {
  const profile = mkdtempSync(join(tmpdir(), 'llsa-usage-'))
  const stateDir = join(profile, 'superagent')
  mkdirSync(stateDir)
  const file = collaborationStore(stateDir)
  mkdirSync(join(profile, 'collab'), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE agents (id TEXT, run_id TEXT, data TEXT);
    CREATE TABLE work_items (id TEXT, run_id TEXT, data TEXT);
    CREATE TABLE usage_calls (id TEXT, run_id TEXT, data TEXT);`)
  const insert = (table, id, data) => db.prepare(`INSERT INTO ${table} (id, run_id, data) VALUES (?, ?, ?)`).run(id, RUN, JSON.stringify(data))
  db.prepare('INSERT INTO runs (id, data) VALUES (?, ?)').run(RUN, JSON.stringify({ id: RUN, ticketId: TICKET, source: 'superagent' }))
  insert('agents', 'worker-abc', { role: 'coordinator' })
  insert('agents', 'collab-1', { role: 'implementer' })
  insert('agents', 'collab-2', { role: 'implementer' })
  insert('work_items', 'work-1', { state: 'succeeded' })
  insert('work_items', 'work-2', { state: 'succeeded' })
  insert('usage_calls', 'call-1', { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 800 })
  insert('usage_calls', 'call-2', { inputTokens: 500, outputTokens: 50, cachedInputTokens: 400 })
  t.after(() => { db.close(); rmSync(profile, { recursive: true, force: true }) })
  return { profile, stateDir }
}

test('a work order reports its agents, children and tokens', t => {
  const { stateDir } = fixture(t)
  const usage = ticketUsage(stateDir, TICKET)
  assert.equal(usage.agents, 3)
  assert.equal(usage.children, 2)
  assert.equal(usage.calls, 2)
  assert.equal(usage.inputTokens, 1500)
  assert.equal(usage.outputTokens, 250)
  assert.equal(usage.cachedInputTokens, 1200)
})

test('another ticket or a missing store reports no usage instead of guessing', t => {
  const { stateDir } = fixture(t)
  assert.equal(ticketUsage(stateDir, 'ticket-unknown'), undefined)
  assert.equal(ticketUsage(stateDir, ''), undefined)
  const empty = mkdtempSync(join(tmpdir(), 'llsa-usage-empty-'))
  t.after(() => rmSync(empty, { recursive: true, force: true }))
  mkdirSync(join(empty, 'superagent'))
  assert.equal(ticketUsage(join(empty, 'superagent'), TICKET), undefined)
})
