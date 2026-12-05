import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Runtime, defersReadyCompletion } from '../src/app/runtime.ts'
import { stillWriting } from '../src/app/delivered.ts'
import { liftSessionArchive } from '../src/app/sessions.ts'
import { localArtifactReceipts } from '../src/app/local-artifacts.ts'

// One abandoned ticket kept the shared directory from ever being cleared: the delivery guard treated "not ended" as
// "still writing", and a ticket whose worker already reported ready is not writing anything.
test('only a running assignment without a terminal report holds the shared directory', () => {
  const at = directory => ({ ended: undefined, execution: { directory }, assignments: [{ state: 'running', report: { state: 'progress' } }] })
  assert.equal(stillWriting(at('work'), 'work'), true)
  assert.equal(stillWriting({ ...at('work'), assignments: [{ state: 'running', report: { state: 'ready' } }] }, 'work'), false)
  assert.equal(stillWriting({ ...at('work'), assignments: [{ state: 'running', report: { state: 'failed' } }] }, 'work'), false)
  assert.equal(stillWriting({ ...at('work'), assignments: [{ state: 'ended', report: { state: 'progress' } }] }, 'work'), false)
  assert.equal(stillWriting({ ...at('work'), ended: { at: 'x', by: 'executor', outcome: 'completed' } }, 'work'), false)
  assert.equal(stillWriting(at('other'), 'work'), false)
})

// A ready report used to be held open whenever a collaboration lifecycle adapter was attached, so a ticket
// whose reviewer could not take a turn stayed `running` with its files already written. Only the deployment's
// own `requireCollaboration` gate may defer completion now.
test('only an explicit requireCollaboration gate defers a ready report', () => {
  assert.equal(defersReadyCompletion(undefined), false)
  assert.equal(defersReadyCompletion(false), false)
  assert.equal(defersReadyCompletion(true), true)
})

// The Harness rejects every step of an archived Session, and nothing in the ticket state shows it. The plugin
// owns these Sessions, so it lifts the archive instead of leaving the work order silently stalled.
test('the plugin lifts the archive on its own Session and reports it', async () => {
  const lifted = []
  const warned = []
  const ctx = (archived) => ({
    workspaceRegistry: {
      archivedSessionIds: archived,
      async unarchiveSession(id) { lifted.push(id) },
    },
    logger: { warn(message, id) { warned.push([message, id]) } },
  })

  assert.equal(await liftSessionArchive(ctx(['orchestrator-a', 'worker-b']), 'orchestrator-a'), true)
  assert.deepEqual(lifted, ['orchestrator-a'])
  assert.equal(warned.length, 1)

  // A Session that is not archived is left alone: no unarchive call, no warning.
  assert.equal(await liftSessionArchive(ctx(['orchestrator-a']), 'worker-zzz'), false)
  assert.deepEqual(lifted, ['orchestrator-a'])
  assert.equal(warned.length, 1)
})

// Reception stores the trigger and a later pass creates the ticket, so the coordinator needs the lookup to
// wait a little before returning a ticket ID.
test('a submitted trigger resolves to the ticket a later pass creates', async () => {
  let pumps = 0
  const ticket = { id: 'ticket-1', origin: { triggerId: 'local-1', triggerIds: ['local-1'] } }
  const host = lookup => Object.setPrototypeOf({
    ticketByTrigger: lookup,
    closing: () => false,
    async pump() { pumps++ },
  }, Runtime.prototype)

  // Nothing exists yet: the first two passes see an empty table, the third sees the ticket.
  const late = [undefined, undefined, ticket]
  let seen = 0
  const found = await host(() => late[Math.min(seen++, late.length - 1)]).ticketForTrigger('local-1')
  assert.equal(found, ticket)
  assert.equal(pumps, 2)

  // A trigger that never becomes a ticket gives up instead of waiting forever.
  pumps = 0
  assert.equal(await host(() => undefined).ticketForTrigger('local-missing'), undefined)
})

// A work order takes minutes; a conversation that looks once reports "still running" and ends its turn before the
// result exists, which reads as the work order never coming back. The read can hold until the ticket ends.
test('a status read can wait for the ticket to end', async () => {
  let reads = 0, renders = 0, pending = 1
  const host = Object.setPrototypeOf({
    store: { tickets: { get: () => ({ id: 't', ended: ++reads >= 2 ? { outcome: 'completed' } : undefined }) } },
    closing: () => false, lifetime: new AbortController().signal,
    localDeliveryState: () => ({ pending: pending-- > 0 }),
    ticketView: (ticket, delivery) => { renders++; return { state: ticket.ended ? 'ended' : 'running', deliveryPending: delivery.pending } },
  }, Runtime.prototype)
  const waited = await host.localTicketView({ ticketId: 't', waitMs: 2000 })
  assert.equal(waited.state, 'ended')
  assert.equal(waited.deliveryPending, false)
  assert.equal(reads, 3)
  assert.equal(renders, 1)

  // Without waitMs it answers at once, so a plain progress read never blocks.
  reads = 0
  const immediate = await host.localTicketView({ ticketId: 't' })
  assert.equal(immediate.state, 'running')
  assert.equal(reads, 1)

  // A ticket that never ends releases the caller at the deadline instead of hanging.
  const stuck = Object.setPrototypeOf({ ...host, store: { tickets: { get: () => ({ id: 't' }) } } }, Runtime.prototype)
  assert.equal((await stuck.localTicketView({ ticketId: 't', waitMs: 50 })).state, 'running')
})

test('a persisted trigger remains queryable while ticket admission is asynchronous', async t => {
  const database = new DatabaseSync(':memory:')
  t.after(() => database.close())
  database.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const base = Runtime.prototype
  const host = Object.assign(Object.create(base), {
    closing: () => false, stopped: new AbortController(),
    store: {
      db: database,
      triggers: { get: id => id === 'local-known' ? { source: 'local' } : undefined, disposition: () => undefined },
      tickets: { get: id => { const row = database.prepare('SELECT value FROM ticket WHERE id=?').get(id); return row && JSON.parse(row.value) } },
    },
    ticketView: ticket => ({ found: true, ticketId: ticket.id }),
  })
  assert.deepEqual(await host.localTicketView({ triggerId: 'local-unknown' }), { found: false, state: 'not_found' })
  assert.deepEqual(await host.localTicketView({ triggerId: 'local-known' }), { found: false, state: 'queued', triggerId: 'local-known' })
  const admitted = host.localTicketView({ ticketId: 'unknown-ticket', triggerId: 'local-known', waitMs: 150 })
  database.prepare('INSERT INTO ticket VALUES (?,?)').run('t', JSON.stringify({ id: 't', origin: { triggerIds: ['local-known'] } }))
  assert.deepEqual(await admitted, { found: true, ticketId: 't' })
  host.store.triggers.disposition = () => ({ filtered: { code: 'test' } })
  database.exec('DELETE FROM ticket')
  assert.deepEqual(await host.localTicketView({ triggerId: 'local-known' }), { found: false, state: 'filtered', triggerId: 'local-known' })
})

test('the explicit workspace reports only bytes bound to the original local delivery receipt', t => {
  const directory = mkdtempSync(join(tmpdir(), 'llsa-explicit-ticket-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'answer.md')
  writeFileSync(path, 'approved\n')
  writeFileSync(join(directory, 'old-draft.md'), 'unrelated')
  const artifactFiles = ['answer.md']
  const channel = { source: 'local', thread: 'request-1', address: { requestId: 'request-1' } }
  const trigger = { source: 'local', actor: { source: 'local', id: 'owner' }, human: true, addressed: 'direct',
    channel, meta: { artifactContract: { files: artifactFiles } } }
  const ticket = { id: 't', origin: { triggerId: 'local-1' }, execution: { directory }, assignments: [],
    ended: { outcome: 'completed' } }
  const evidence = () => ({ passed: true, files: localArtifactReceipts(directory, artifactFiles), inputs: [] })
  const issued = { replyId: 'r', evidence: evidence() }
  const receipt = { id: 'r', status: 'sent', kind: 'reply', text: 'Approved answer', ticketId: 't', channel }
  const host = {
    machine: { stateDir: directory },
    store: { triggers: { get: () => trigger }, receipts: { get: () => receipt } },
    collabBridge: {
      localArtifactWorkspace: () => ({ directory, files: artifactFiles, inputs: [] }),
      localArtifactEvidence: evidence, issuedLocalArtifactEvidence: () => issued,
    },
  }
  const format = () => Runtime.prototype.ticketView.call(host, ticket, { pending: false })
  const delivered = format()
  assert.deepEqual(delivered.deliveryReceipt, { replyId: 'r', status: 'sent', text: 'Approved answer' })
  assert.equal(delivered.deliveryStatus, 'sent')
  assert.deepEqual(delivered.delivered, { directory, files: issued.evidence.files })
  assert.deepEqual(format().deliveryReceipt, delivered.deliveryReceipt)
  receipt.channel = { ...channel, thread: 'another-request' }
  assert.equal(format().deliveryReceipt, null)
  receipt.channel = channel
  writeFileSync(path, 'tampered\n')
  const changed = format()
  assert.equal(changed.deliveryReceipt, null)
  assert.equal(changed.deliveryStatus, 'unverified')
  assert.equal(changed.delivered, null)
  assert.equal(changed.artifactWorkspace.outputs[0].status, 'draft')
  assert.deepEqual(changed.artifactWorkspace.files, artifactFiles)
})

test('only the latest linked local reply affects the ticket delivery wait', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE effect (kind TEXT, key TEXT);
    CREATE TABLE collab_bridge_events (id TEXT, ticket_id TEXT, seq INTEGER);
    CREATE TABLE collab_bridge_local_replies (report_id TEXT, reply_id TEXT);
    CREATE TABLE outbox(id TEXT, value TEXT);
    INSERT INTO collab_bridge_events VALUES ('older', 't', 1), ('newer', 't', 2);
    INSERT INTO collab_bridge_local_replies VALUES ('older','old-r'), ('newer','new-r');`)
  const reply = status => JSON.stringify({ ticketId: 't', kind: 'reply', status, channel: { source: 'local' } })
  db.prepare('INSERT INTO outbox VALUES (?,?), (?,?)').run('old-r', reply('pending'), 'new-r', reply('dropped'))
  const state = () => Runtime.prototype.localDeliveryState.call({ store: { db } }, 't')
  assert.deepEqual(state(), { pending: false, dropped: true })
  db.prepare("UPDATE outbox SET value=? WHERE id='new-r'").run(reply('pending'))
  assert.deepEqual(state(), { pending: true, dropped: false })
  db.prepare("UPDATE outbox SET value=? WHERE id='new-r'").run(reply('sent'))
  assert.deepEqual(state(), { pending: false, dropped: false })
})
