import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Runtime, defersReadyCompletion } from '../src/app/runtime.ts'
import { stillWriting } from '../src/app/delivered.ts'
import { liftSessionArchive } from '../src/app/sessions.ts'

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
// wait a little; without it the tool could only ever name a triggerId, which no status call accepts.
test('a submitted trigger resolves to the ticket a later pass creates', async () => {
  let pumps = 0
  const ticket = { id: 'ticket-1', origin: { triggerId: 'local-1', triggerIds: ['local-1'] } }
  const host = (list) => ({
    store: { tickets: { list } },
    closing: () => false,
    async pump() { pumps++ },
  })

  // Nothing exists yet: the first two passes see an empty table, the third sees the ticket.
  const late = [undefined, undefined, ticket]
  let seen = 0
  const found = await Runtime.prototype.ticketForTrigger.call(
    host(() => (late[Math.min(seen++, late.length - 1)] ? [ticket] : [])), 'local-1')
  assert.equal(found, ticket)
  assert.equal(pumps, 2)

  // A trigger that never becomes a ticket gives up instead of waiting forever.
  pumps = 0
  assert.equal(await Runtime.prototype.ticketForTrigger.call(host(() => []), 'local-missing'), undefined)
})

// A work order takes minutes; a conversation that looks once reports "still running" and ends its turn before the
// result exists, which reads as the work order never coming back. The read can hold until the ticket ends.
test('a status read can wait for the ticket to end', async () => {
  let calls = 0
  const host = { ticketView: () => ({ state: ++calls >= 2 ? 'ended' : 'running' }) }
  const waited = await Runtime.prototype.localTicketView.call(host, { ticketId: 't', waitMs: 5000 })
  assert.equal(waited.state, 'ended')
  assert.equal(calls, 2)

  // Without waitMs it answers at once, so a plain progress read never blocks.
  calls = 0
  const immediate = await Runtime.prototype.localTicketView.call(host, { ticketId: 't' })
  assert.equal(immediate.state, 'running')
  assert.equal(calls, 1)

  // A ticket that never ends releases the caller at the deadline instead of hanging.
  const stuck = { ticketView: () => ({ state: 'running' }) }
  assert.equal((await Runtime.prototype.localTicketView.call(stuck, { ticketId: 't', waitMs: 50 })).state, 'running')
})

