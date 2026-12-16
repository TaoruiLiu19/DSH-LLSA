import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { DesktopInbox } from '../src/app/desktop-inbox.ts'
import { Runtime } from '../src/app/runtime.ts'
import { Store } from '../src/app/store.ts'
import { key } from '../src/core/index.ts'

const agent = id => ({ id, session: { id } })
const call = (agent, callId, rootCallId = callId) => ({ agent, rootCallId, callId, signal: new AbortController().signal })
const input = { prompt: 'Review the table.', directRoute: true }

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'llsa-desktop-turn-'))
  const path = join(base, 'state', 'store.sqlite')
  const owner = agent('desktop-a'), other = agent('desktop-b')
  const agents = new Map([[owner.id, owner], [other.id, other]])
  const boundary = { openTurnStartSeq: 0, lastTurn: 1, lastStepStartSeq: 1 }
  agents.turnBoundaryOf = session => {
    assert.equal(agents.get(session.id).session, session)
    return boundary
  }
  const passes = { count: 0, request() { this.count++ } }
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    machine: { localOnly: true, stateDir: join(base, 'state') },
    configured: () => true, closing: () => false, stopped: new AbortController(), passes,
    engine: { receive(trigger) { runtime.store.triggers.save(trigger); return 'stored' } },
  })
  Object.defineProperty(runtime, 'ctx', { value: { agents } })
  function open() {
    runtime.store?.close()
    runtime.store = new Store(path)
    runtime.desktopInbox = new DesktopInbox(runtime.store.db)
  }
  open()
  t.after(() => { runtime.store.close(); rmSync(base, { recursive: true, force: true }) })
  return { runtime, passes, agents, owner, other, boundary, base, open }
}

test('a Harness retry with new call IDs and a later step schedules a single durable work order', async t => {
  const { runtime, owner, passes, boundary, agents, open } = fixture(t)
  const context = new Context()
  context.provide('systemPrompt', { tools() {} })
  const tools = context.plugin(ToolsService)
  await tools
  t.after(() => tools.dispose())
  const name = 'llsa_start_ticket'
  const unregister = context.tools.register({
    name, description: 'Test local intake without starting a model.',
    parameters: { type: 'object' },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, execution) => runtime.submitDesktopLocal(args, execution),
  })
  t.after(() => unregister())
  const pipeline = new ToolExecutionPipeline(context)
  const run = async id => {
    const calls = [{ type: 'tool_call', id, name, arguments: JSON.stringify(input) }]
    const { results } = await executeToolBatch({ calls, agent: owner, signal: new AbortController().signal }, pipeline, () => 1)
    return results[0].result.value
  }
  const first = await run('original')
  assert.equal(first.reused, false)
  boundary.lastStepStartSeq++
  const repeated = { triggerId: first.triggerId, reused: true }
  assert.deepEqual(await run('retry'), repeated)
  open()
  const current = agent(owner.id)
  agents.set(owner.id, current)
  assert.deepEqual(runtime.submitDesktopLocal(input, call(current, 'nested', 'new-parent')), repeated)
  assert.equal(runtime.desktopInbox.owner(first.triggerId), owner.id)
  assert.equal(runtime.store.db.prepare('SELECT count(*) AS total FROM trigger').get().total, 1)
  assert.equal(passes.count, 1)
})

test('request scope includes normalized task, directory, session and both turn identifiers', t => {
  const { runtime, owner, other, boundary, base, passes } = fixture(t)
  const submit = (task, who = owner, id = 'same') => runtime.submitDesktopLocal(task, call(who, id))
  const task = { ...input, directory: base }
  const first = submit(task)
  const equivalent = { directory: ' ' + base + sep + '.' + sep + ' ', outputFormat: 'text', directRoute: true,
    prompt: '  ' + task.prompt + '\n', requestId: 'forged-id' }
  assert.deepEqual(submit(equivalent, owner, 'different'), { triggerId: first.triggerId, reused: true })
  assert.throws(() => submit({ ...task, directory: 'relative' }), /absolute path/)
  const ids = [first.triggerId]
  for (const change of [
    { prompt: 'Review other data.' }, { directory: join(base, 'elsewhere') }, { directory: undefined },
    { outputFormat: 'json' }, { artifactFiles: ['a.md'] }, { artifactFiles: ['b.md'] },
    { artifactFiles: ['a.md'], artifactInputs: ['data.csv'] },
  ]) ids.push(submit({ ...task, ...change }).triggerId)
  ids.push(submit(task, other).triggerId)
  boundary.lastTurn++
  ids.push(submit(task).triggerId)
  boundary.openTurnStartSeq++
  ids.push(submit(task).triggerId)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(passes.count, ids.length)
})

test('without a trustworthy open turn, use only the exact session, root and call ID tuple', t => {
  const { runtime, owner, agents } = fixture(t)
  const nested = call(owner, 'child', 'parent')
  const expected = 'desktop-' + key(JSON.stringify([owner.id, 'parent', 'child']))
  const receipt = { triggerId: 'local-' + key(expected), reused: true }
  for (const [index, project] of [
    undefined, () => ({ openTurnStartSeq: null, lastTurn: 7 }), () => ({ openTurnStartSeq: -1, lastTurn: 7 }),
    () => ({ openTurnStartSeq: 1, lastTurn: 0 }), () => ({ openTurnStartSeq: 1.5, lastTurn: 1 }),
    () => { throw new Error('projection unavailable') },
  ].entries()) {
    agents.turnBoundaryOf = project
    assert.deepEqual(runtime.submitDesktopLocal(input, nested), { ...receipt, reused: index !== 0 })
  }
  assert.throws(() => runtime.submitDesktopLocal({ ...input, prompt: 'different' }, nested), /different content/)
  assert.notEqual(runtime.submitDesktopLocal(input, call(owner, 'child', 'other')).triggerId, receipt.triggerId)
  assert.notEqual(runtime.submitDesktopLocal(input, call(owner, 'other', 'parent')).triggerId, receipt.triggerId)
  assert.throws(() => runtime.submitDesktopLocal(input, call(owner, '')), /tool call identity/)
})

test('forged, retired, missing or aborted agents cannot claim a submission or recover its result', async t => {
  const { runtime, owner, other, agents, passes } = fixture(t)
  const valid = call(owner, 'start')
  const spoofed = call(agent(owner.id), 'spoof')
  const cancelled = { ...valid, signal: AbortSignal.abort() }
  const mismatched = agent('mismatch')
  agents.set(mismatched.id, mismatched)
  mismatched.session.id = owner.id
  for (const execution of [undefined, call(undefined, 'empty'), spoofed, cancelled, call(mismatched, 'drift')])
    assert.throws(() => runtime.submitDesktopLocal(input, execution), /current Harness session/)
  assert.equal(passes.count, 0)
  const { triggerId } = runtime.submitDesktopLocal(input, valid)
  const { requestId } = runtime.store.triggers.get(triggerId).meta
  assert.throws(() => runtime.submitLocal({ ...input, requestId }), /different submission/)
  const foreign = call(other, 'start')
  const second = runtime.submitDesktopLocal({ ...input, requestId }, foreign)
  assert.notEqual(second.triggerId, triggerId)
  const ticket = { id: 'first', title: 'Result', origin: { triggerId, triggerIds: [triggerId] }, assignments: [], undelivered: [] }
  runtime.store.tickets.save(ticket)
  assert.equal((await runtime.ticketForTrigger(triggerId, valid)).id, ticket.id)
  assert.equal((await runtime.localTicketView({ triggerId }, valid)).ticketId, ticket.id)
  for (const execution of [foreign, spoofed, undefined, cancelled]) {
    assert.equal(await runtime.ticketForTrigger(triggerId, execution), undefined)
    for (const query of [{ triggerId }, { ticketId: ticket.id }])
      assert.equal((await runtime.localTicketView(query, execution))?.ticketId, undefined)
  }
  ticket.origin.triggerIds.push(second.triggerId)
  runtime.store.tickets.save(ticket)
  assert.equal(await runtime.ticketForTrigger(triggerId, valid), undefined)
  assert.equal((await runtime.localTicketView({ ticketId: ticket.id }, valid))?.ticketId, undefined)
  const pending = runtime.submitDesktopLocal({ ...input, prompt: 'Queued work.' }, valid)
  runtime.pump = async () => {
    agents.set(owner.id, agent(owner.id))
    runtime.store.tickets.save({ ...ticket, id: 'later', origin: { triggerId: pending.triggerId, triggerIds: [pending.triggerId] } })
  }
  assert.equal(await runtime.ticketForTrigger(pending.triggerId, valid), undefined)
  assert.throws(() => runtime.submitDesktopLocal(input, valid), /current Harness session/)
})

test('artifact rule key order is immaterial but different checks create separate work', t => {
  const { runtime, owner } = fixture(t)
  const submit = (rule, id) => runtime.submitDesktopLocal({ ...input, artifactFiles: ['a.md'], artifactChecks: [rule] }, call(owner, id))
  const first = submit({ path: 'a.md', minHttpLinks: 1, requiredHeadings: ['First'] }, 'original')
  const repeated = submit({ requiredHeadings: [' First '], minHttpLinks: 1, path: 'a.md' }, 'retry')
  assert.deepEqual(repeated, { triggerId: first.triggerId, reused: true })
  assert.notEqual(submit({ path: 'a.md', minHttpLinks: 2, requiredHeadings: ['First'] }, 'changed').triggerId, first.triggerId)
})
