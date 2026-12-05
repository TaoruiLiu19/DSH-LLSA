import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { z } from 'zod'
import { ArtifactChecks, ArtifactChecksToolSchema } from '../src/app/artifact-rules.ts'
import { DesktopInbox } from '../src/app/desktop-inbox.ts'
import { Runtime } from '../src/app/runtime.ts'
import { Store } from '../src/app/store.ts'

const agent = id => ({ id, session: { id } })
const call = (agent, callId, rootCallId = callId) => ({
  agent, callId, rootCallId, signal: new AbortController().signal,
  ...(callId !== rootCallId ? { parent: Symbol('test-parent') } : {}),
})

test('the desktop artifact-check schema preserves visible Zod constraints without converter metadata', () => {
  const expected = JSON.parse(JSON.stringify(z.toJSONSchema(ArtifactChecks)))
  delete expected.$schema
  assert.deepEqual(ArtifactChecksToolSchema, expected)
  assert.deepEqual(new Set(Reflect.ownKeys(ArtifactChecksToolSchema)), new Set(Object.keys(expected)))
})

function host(path, ...agents) {
  const store = new Store(path)
  const registered = new Map(agents.map(agent => [agent.id, agent]))
  const passes = { requested: 0, request() { this.requested++ } }
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    store, desktopInbox: new DesktopInbox(store.db), machine: { localOnly: true },
    configured: () => true, closing: () => false, stopped: new AbortController(), passes,
    engine: { receive(trigger) { store.triggers.save(trigger); return 'stored' } },
    localDeliveryState: () => ({ pending: false }),
    ticketView: ticket => ({ found: true, ticketId: ticket.id, state: ticket.ended ? 'ended' : 'running' }),
  })
  Object.defineProperty(runtime, 'ctx', { value: { agents: registered } })
  return runtime
}

test('the installed Harness pipeline carries the same Agent through a global tool dispatch', async t => {
  const base = mkdtempSync(join(tmpdir(), 'llsa-inbox-native-'))
  const owner = agent('desktop-owner'), stranger = agent('desktop-stranger')
  const runtime = host(join(base, 'store.sqlite'), owner, stranger)
  const context = new Context()
  context.provide('systemPrompt', { tools() {} })
  const tools = context.plugin(ToolsService)
  await tools
  t.after(async () => { await tools.dispose(); runtime.store.close(); rmSync(base, { recursive: true, force: true }) })

  const signal = new AbortController().signal
  const name = 'inbox_identity_probe'
  const registered = context.tools.register({
    name,
    description: 'Exercise inbox authorization through the installed Harness pipeline.',
    parameters: { type: 'object' },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (_args, execution) => runtime.localDesktopInbox({}, execution),
  })
  const pipeline = new ToolExecutionPipeline(context)
  const calls = [{ type: 'tool_call', id: 'root', name, arguments: '{}' }]
  const submitted = runtime.submitDesktopLocal({ prompt: 'Check ownership from the native tool pipeline.' }, call(owner, 'start'))
  const dispatch = async agent => (await executeToolBatch({ calls, agent, signal }, pipeline, () => 1)).results[0].result

  assert.deepEqual((await dispatch(owner)).value.items.map(item => item.triggerId), [submitted.triggerId])
  assert.deepEqual((await dispatch(stranger)).value.items, [])
  assert.equal((await dispatch(undefined)).isError, true)

  const nested = await pipeline.prepare({ name, callId: 'child', rootCallId: 'root', parent: 'root', arguments: {}, signal, agent: owner })
  assert.equal(nested.kind, 'dispatch')
  assert.equal(nested.exec.rootCallId, 'root')
  assert.equal(nested.exec.agent, owner)
  const result = await pipeline.complete(nested.exec, await pipeline.dispatch(nested.exec))
  assert.deepEqual(result.value.items.map(item => item.triggerId), [submitted.triggerId])
  registered()
})

test('the same root or nested execution binds one durable work order to its current session', t => {
  const base = mkdtempSync(join(tmpdir(), 'llsa-inbox-submit-'))
  const a = agent('desktop-a'), b = agent('desktop-b')
  const runtime = host(join(base, 'store.sqlite'), a, b)
  t.after(() => { runtime.store.close(); rmSync(base, { recursive: true, force: true }) })
  const nested = call(a, 'tool-call', 'outer-call')
  const input = { prompt: 'Prepare the results.' }
  const receipt = runtime.submitDesktopLocal(input, nested)
  assert.deepEqual(runtime.submitDesktopLocal(input, nested), { triggerId: receipt.triggerId, reused: true })
  assert.equal(runtime.passes.requested, 1)
  assert.equal(runtime.desktopInbox.owner(receipt.triggerId), a.id)
  assert.throws(() => runtime.submitDesktopLocal({ prompt: 'Different prompt' }, nested), /reused with different content/)
  assert.throws(() => runtime.submitDesktopLocal(input, call(agent(a.id), 'spoofed')), /current Harness session/)
  assert.throws(() => runtime.submitDesktopLocal(input), /current Harness session/)
  const other = runtime.submitDesktopLocal(input, call(b, 'tool-call', 'outer-call'))
  assert.notEqual(other.triggerId, receipt.triggerId)
  assert.deepEqual(runtime.localDesktopInbox({}, nested).items.map(row => row.triggerId), [receipt.triggerId])
  assert.deepEqual(runtime.localDesktopInbox({}, call(b, 'check')).items.map(row => row.triggerId), [other.triggerId])
})

test('reopen with a fresh Agent for the same session; other sessions and legacy callers cannot read its owned ticket', async t => {
  const base = mkdtempSync(join(tmpdir(), 'llsa-inbox-reopen-'))
  const path = join(base, 'store.sqlite')
  const first = agent('desktop-a')
  const original = host(path, first)
  original.desktopInbox.bind('another-trigger', first.id)
  const older = original.submitDesktopLocal({ prompt: 'First request' }, call(first, 'older'))
  const newer = original.submitDesktopLocal({ prompt: 'Second request' }, call(first, 'newer'))
  const ticket = { id: 'finished', title: 'Second request', origin: {
    triggerId: newer.triggerId, triggerIds: [newer.triggerId, 'another-trigger'],
  }, assignments: [], undelivered: [], ended: { outcome: 'completed' } }
  original.store.tickets.save(ticket)
  original.store.tickets.save({ ...ticket, id: 'legacy', origin: { triggerId: 'legacy-trigger', triggerIds: ['legacy-trigger'] } })
  original.store.close()
  const reopened = agent('desktop-a'), stranger = agent('desktop-b')
  const runtime = host(path, reopened, stranger)
  t.after(() => { runtime.store.close(); rmSync(base, { recursive: true, force: true }) })
  const owner = call(reopened, 'read')
  const page = runtime.localDesktopInbox({ limit: 1 }, owner)
  assert.deepEqual(page.items.map(row => [row.ticketId, row.triggerId, row.state]), [['finished', newer.triggerId, 'ended']])
  assert.deepEqual(runtime.localDesktopInbox({ beforeSeq: page.nextBeforeSeq, limit: 1 }, owner).items.map(row => row.triggerId), [older.triggerId])
  assert.deepEqual(runtime.localDesktopInbox({ limit: 1 }, owner), page)
  assert.deepEqual(runtime.localDesktopInbox({}, call(stranger, 'read')).items, [])
  assert.throws(() => runtime.localDesktopInbox({}), /current Harness session/)
  assert.deepEqual(await runtime.localTicketView({ triggerId: newer.triggerId }, owner), { found: true, ticketId: 'finished', state: 'ended' })
  assert.equal((await runtime.ticketForTrigger(newer.triggerId, owner))?.id, 'finished')
  assert.equal(await runtime.ticketForTrigger(newer.triggerId), undefined)
  for (const query of [{ ticketId: 'finished' }, { triggerId: newer.triggerId }, { triggerId: 'another-trigger' }]) {
    assert.deepEqual(await runtime.localTicketView(query, call(stranger, 'foreign')), { found: false, state: 'not_found' })
    assert.deepEqual(await runtime.localTicketView(query), { found: false, state: 'not_found' })
  }
  assert.deepEqual(await runtime.localTicketView({ ticketId: 'legacy' }), { found: true, ticketId: 'legacy', state: 'ended' })
})

test('mixed-origin tickets expose neither another session’s result, title, nor outcome', async t => {
  const base = mkdtempSync(join(tmpdir(), 'llsa-inbox-group-'))
  const a = agent('desktop-a'), b = agent('desktop-b')
  const runtime = host(join(base, 'store.sqlite'), a, b)
  t.after(() => { runtime.store.close(); rmSync(base, { recursive: true, force: true }) })
  const aCall = call(a, 'a'), bCall = call(b, 'b')
  const one = runtime.submitDesktopLocal({ prompt: 'First owner’s task' }, aCall)
  const two = runtime.submitDesktopLocal({ prompt: 'Second owner’s task' }, bCall)
  const legacy = 'unbound-browser-trigger'
  const ticket = { id: 'shared', title: 'THIRD-PARTY TITLE', origin: {
    triggerId: one.triggerId, triggerIds: [one.triggerId, two.triggerId],
  }, assignments: [], undelivered: [], ended: { outcome: 'completed' } }
  runtime.store.tickets.save(ticket)
  for (const [execution, triggerId, title] of [[aCall, one.triggerId, 'First owner’s task'], [bCall, two.triggerId, 'Second owner’s task']]) {
    assert.deepEqual(await runtime.localTicketView({ ticketId: 'shared' }, execution), { found: false, state: 'not_found' })
    assert.deepEqual(await runtime.localTicketView({ triggerId }, execution), { found: false, state: 'not_found' })
    assert.equal(await runtime.ticketForTrigger(triggerId, execution), undefined)
    assert.deepEqual(runtime.localDesktopInbox({}, execution).items, [{
      seq: execution === aCall ? 1 : 2, triggerId, ticketId: null, title, state: 'unavailable', outcome: null,
    }])
  }
  runtime.store.tickets.save({ ...ticket, id: 'mixed', origin: { triggerId: legacy, triggerIds: [legacy, one.triggerId] } })
  assert.deepEqual(await runtime.localTicketView({ triggerId: legacy }), { found: false, state: 'not_found' })
  assert.deepEqual(await runtime.localTicketView({ triggerId: legacy }, aCall), { found: false, state: 'not_found' })
  assert.deepEqual(await runtime.localTicketView({ ticketId: 'mixed' }, aCall), { found: false, state: 'not_found' })
})

test('a failed desktop submission transaction rolls back both the trigger and the ownership', t => {
  const base = mkdtempSync(join(tmpdir(), 'llsa-inbox-rollback-'))
  const a = agent('desktop-a')
  const runtime = host(join(base, 'store.sqlite'), a)
  t.after(() => { runtime.store.close(); rmSync(base, { recursive: true, force: true }) })
  // The incomplete fixture omits the staging table, so staging fails after admission and ownership were recorded.
  const input = { prompt: 'Deliver a note.', artifactFiles: ['note.md'], workspaceFiles: [{ path: 'note.md', text: '# starter' }] }
  assert.throws(() => runtime.submitDesktopLocal(input, call(a, 'write')), /local_workspace_staging/)
  assert.equal(runtime.store.db.prepare('SELECT count(*) AS count FROM trigger').get().count, 0)
  assert.equal(runtime.store.db.prepare('SELECT count(*) AS count FROM local_desktop_submission').get().count, 0)
  assert.equal(runtime.passes.requested, 0)
})
