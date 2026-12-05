import assert from 'node:assert/strict'
import test from 'node:test'
import { cancelled, stopSubagents, untilQuiet } from '../src/executor/background.ts'

test('worker settlement joins both Harness subagent API generations', async () => {
  const agent = { id: 'worker-ticket', status: 'idle' }
  const signal = new AbortController().signal
  for (const method of ['waitForChildren', 'waitForTreeWork']) {
    let joins = 0
    const ctx = { get: name => name === 'subagents' ? {
      [method]: async parent => {
        assert.equal(parent, agent)
        return ++joins === 1
      },
    } : undefined }
    assert.equal(await untilQuiet(ctx, agent, signal), true)
    assert.equal(joins, 2)
  }
})

test('an aborted idle check detaches without starting a second tree join', async () => {
  const agent = { id: 'worker-ticket', status: 'idle' }
  const interrupted = new AbortController()
  const next = new AbortController()
  const tree = Promise.withResolvers()
  let joins = 0
  const ctx = { get: name => name === 'subagents' ? {
    waitForTreeWork() { joins++; return tree.promise },
  } : undefined }
  const first = untilQuiet(ctx, agent, interrupted.signal)
  const second = untilQuiet(ctx, agent, next.signal)
  interrupted.abort()
  assert.equal(await first, false)
  tree.resolve(false)
  assert.equal(await second, true)
  assert.equal(joins, 1)
})

test('stopping a resumable tree interrupts live descendants before canceling a woken worker', async () => {
  const calls = []
  const agent = { id: 'worker-ticket', status: 'running',
    cancel(cause, options) { calls.push(['cancel', cause, options]) },
    async whenIdle() { calls.push(['idle']) } }
  const descendants = [{ id: 'finished' }, { id: 'direct' }, { id: 'nested' }]
  const ctx = {
    agents: { get: id => id === 'finished' ? undefined : {} },
    get: () => ({
      async listDescendants(id) { assert.equal(id, agent.id); return descendants },
      interrupt(id, authority) { assert.deepEqual(authority, { kind: 'ancestor', agent }); calls.push(['interrupt', id]) },
      async waitForTreeWork(root) { assert.equal(root, agent); calls.push(['join']); return false },
      drainDescendants() { assert.fail('a resumable worker must retain tree admission') },
    }),
  }
  await stopSubagents(ctx, agent, true)
  assert.deepEqual(calls, [
    ['interrupt', 'nested'], ['interrupt', 'direct'], ['join'],
    ['cancel', { kind: 'user' }, { keepInbox: true }], ['idle'],
  ])
  assert.equal(cancelled.delete(agent), true)
})
